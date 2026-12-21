import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  collectNeedsYouThreads,
  collectAutomationRepairs,
  createInboxReturnTracker,
  isThreadWorking,
  NEEDS_YOU_REASON_CLASSES,
  needsYouFailureSummary,
  needsYouReasonClass,
  nextNeedsYouThread,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
  threadNeedsYouReason,
} from "./threadInbox.ts";

const environmentId = EnvironmentId.make("environment-1");

function thread(id: string, working: boolean) {
  return {
    id: ThreadId.make(id),
    environmentId,
    createdBy: "user" as "user" | "agent" | "system",
    createdAt: "2026-06-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    latestUserMessageAt: null as string | null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-06-01T00:00:00.000Z",
        }
      : null,
  };
}

describe("createInboxReturnTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("stamps a thread when it stops working, but never on the first observation", () => {
    const tracker = createInboxReturnTracker();
    const first = tracker.observe([thread("a", true), thread("b", false)]);
    expect(first.returnedAt(thread("a", true))).toBeUndefined();
    expect(first.returnedAt(thread("b", false))).toBeUndefined();

    const held = tracker.observe([thread("a", false), thread("b", false)]);
    vi.advanceTimersByTime(2_000);
    const second = tracker.observe([thread("a", false), thread("b", false)]);
    expect(second.returnedAt(thread("a", false))).toBeDefined();
    expect(second.returnedAt(thread("b", false))).toBeUndefined();
    expect(tracker.returnedAt(thread("a", false))).toBe(second.returnedAt(thread("a", false)));
    // An earlier observation keeps its answer, so lists built from it stay valid.
    expect(held.isWorking(thread("a", false))).toBe(true);
    expect(held.returnedAt(thread("a", false))).toBeUndefined();
  });

  it("holds only placement, then expires and notifies without another shell event", () => {
    const tracker = createInboxReturnTracker();
    const notify = vi.fn();
    const unsubscribe = tracker.subscribe(notify);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    expect(isThreadWorking(thread("a", false))).toBe(false);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1_999);
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(12_000);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("moves a thread whose run ended long ago at once, as after a reconnect", () => {
    const tracker = createInboxReturnTracker();
    const finished = {
      ...thread("a", false),
      latestRun: {
        runId: RunId.make("ended-while-away"),
        status: "completed" as const,
        requestedAt: "1970-01-01T00:00:02.000Z",
        startedAt: "1970-01-01T00:00:02.000Z",
        completedAt: "1970-01-01T00:00:09.000Z",
        assistantMessageId: null,
      },
    };
    tracker.observe([thread("a", true)]);
    vi.setSystemTime(200_000);
    tracker.observe([finished]);
    expect(tracker.isWorking(finished)).toBe(false);
    expect(tracker.returnedAt(finished)).toBe(200_000);
  });

  it("holds a thread whose background subagent finished long after its turn ended", () => {
    const tracker = createInboxReturnTracker();
    const latestRun = {
      runId: RunId.make("launched-subagent"),
      status: "completed" as const,
      requestedAt: "1970-01-01T00:00:02.000Z",
      startedAt: "1970-01-01T00:00:02.000Z",
      completedAt: "1970-01-01T00:00:09.000Z",
      assistantMessageId: null,
    };
    const runtime = thread("a", true).runtime!;
    const waitingOnSubagent = {
      ...thread("a", false),
      latestRun,
      runtime: { ...runtime, status: "idle" as const },
    };
    const subagentFinished = {
      ...waitingOnSubagent,
      runtime: { ...runtime, status: "completed" as const },
    };
    expect(isThreadWorking(waitingOnSubagent)).toBe(true);
    tracker.observe([waitingOnSubagent]);
    vi.setSystemTime(200_000);
    tracker.observe([waitingOnSubagent]);
    // The parent resumes about 300 ms after the subagent's notification.
    tracker.observe([subagentFinished]);
    expect(tracker.isWorking(subagentFinished)).toBe(true);
    expect(tracker.returnedAt(subagentFinished)).toBeUndefined();
  });

  it("cancels a transient return on resume and grants a fresh grace after the next finish", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", false)]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    tracker.observe([thread("a", true)]);
    expect(tracker.isWorking(thread("a", true))).toBe(true);
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_500);
    tracker.observe([thread("a", true)]);
    vi.advanceTimersByTime(1_000);
    expect(tracker.returnedAt(thread("a", true))).toBeUndefined();
    tracker.observe([thread("a", false)]);
    vi.advanceTimersByTime(1_999);
    expect(tracker.isWorking(thread("a", false))).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tracker.returnedAt(thread("a", false))).toBe(14_500);
  });

  it.each([
    { hasPendingApprovals: true },
    { hasPendingUserInput: true },
    { pendingSubagentRequest: "approval" as const },
    { pendingSubagentRequest: "user_input" as const },
    { pendingGuestMessageCount: 1 },
    { interactionMode: "plan" as const, hasActionableProposedPlan: true },
    { runtime: { ...thread("a", true).runtime!, status: "failed" as const, lastError: "failed" } },
    { pinnedAt: "2026-06-01T00:00:01Z" },
    { settledOverride: "settled" as const },
    { snoozedUntil: "2026-06-02T00:00:00Z" },
    { activeOrderKey: "manual-order" },
  ])("ends a grace immediately for attention or manual placement: %j", (change) => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    tracker.observe([{ ...thread("a", false), ...change }]);
    expect(tracker.isWorking(thread("a", false))).toBe(false);
    expect(tracker.returnedAt(thread("a", false))).toBe(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["interrupted", "cancelled", "rolled_back"] as const)(
    "holds a %s run, because the server can still settle it",
    (status) => {
      const tracker = createInboxReturnTracker();
      const stopped = {
        ...thread("a", false),
        latestRun: {
          runId: RunId.make("stopped"),
          status,
          requestedAt: null,
          startedAt: null,
          completedAt: null,
          assistantMessageId: null,
        },
      };
      tracker.observe([thread("a", true)]);
      tracker.observe([stopped]);
      expect(tracker.isWorking(stopped)).toBe(true);
      tracker.observe([{ ...stopped, settledOverride: "settled" as const }]);
      expect(tracker.isWorking(stopped)).toBe(false);
    },
  );

  it("grants grace after a retained expired snooze", () => {
    const tracker = createInboxReturnTracker();
    const retained = {
      snoozedAt: "1970-01-01T00:00:01.000Z",
      snoozedUntil: "1970-01-01T00:00:05.000Z",
      latestRun: {
        runId: RunId.make("completed-wake"),
        status: "completed" as const,
        requestedAt: "1970-01-01T00:00:02.000Z",
        startedAt: "1970-01-01T00:00:02.000Z",
        completedAt: "1970-01-01T00:00:09.000Z",
        assistantMessageId: null,
      },
    };
    const active = { ...thread("a", true), ...retained };
    const finished = { ...thread("a", false), ...retained };
    tracker.observe([active]);
    tracker.observe([finished]);
    expect(tracker.isWorking(finished)).toBe(true);
    expect(tracker.returnedAt(finished)).toBeUndefined();
    vi.advanceTimersByTime(1_999);
    expect(tracker.isWorking(finished)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tracker.isWorking(finished)).toBe(false);
    expect(tracker.returnedAt(finished)).toBe(12_000);
  });

  it("does not grant grace to a future snooze after background completion", () => {
    const tracker = createInboxReturnTracker();
    const retained = {
      snoozedAt: "1970-01-01T00:00:01.000Z",
      snoozedUntil: "1970-01-01T00:00:30.000Z",
    };
    tracker.observe([{ ...thread("a", true), ...retained }]);
    const finished = { ...thread("a", false), ...retained };
    tracker.observe([finished]);
    expect(tracker.isWorking(finished)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stamps only stable returns and sorts them in their actual return order", () => {
    const tracker = createInboxReturnTracker();
    const a = { ...thread("a", false), createdAt: "1970-01-01T00:00:00Z" };
    const b = { ...thread("b", false), createdAt: "1970-01-01T00:00:00Z" };
    tracker.observe([thread("a", true), thread("b", true)]);
    tracker.observe([a, thread("b", true)]);
    vi.advanceTimersByTime(500);
    tracker.observe([a, b]);
    vi.advanceTimersByTime(1_500);
    expect(tracker.returnedAt(a)).toBe(12_000);
    expect(tracker.returnedAt(b)).toBeUndefined();
    vi.advanceTimersByTime(500);
    expect(sortInboxThreadsByReturn([a, b], tracker.returnedAt).map((entry) => entry.id)).toEqual([
      "b",
      "a",
    ]);
  });

  it("cancels pending timers for removed threads and disabled shelves", () => {
    const tracker = createInboxReturnTracker();
    const notify = vi.fn();
    tracker.subscribe(notify);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    tracker.observe([]);
    expect(vi.getTimerCount()).toBe(0);
    tracker.observe([thread("a", true)]);
    tracker.observe([thread("a", false)]);
    tracker.observe(null);
    vi.advanceTimersByTime(2_000);
    expect(notify).not.toHaveBeenCalled();
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
  });
});

describe("sortWorkingThreadsBySend", () => {
  it("orders by the last message the user sent, not by later runs", () => {
    const sentFirst = {
      ...thread("sent-first", true),
      latestUserAuthoredMessageAt: "2026-06-01T01:00:00.000Z",
      latestRun: {
        runId: RunId.make("run:wake"),
        status: "running" as const,
        requestedAt: "2026-06-01T04:00:00.000Z",
        startedAt: "2026-06-01T04:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    };
    const sentLast = {
      ...thread("sent-last", true),
      latestUserAuthoredMessageAt: "2026-06-01T02:00:00.000Z",
    };
    const launched = { ...thread("launched", true), latestUserAuthoredMessageAt: null };
    expect(
      sortWorkingThreadsBySend([launched, sentFirst, sentLast]).map((thread) => thread.id),
    ).toEqual(["sent-last", "sent-first", "launched"]);
  });

  it("counts a steer as a send on a server without authored message times", () => {
    const run = {
      runId: RunId.make("run:first"),
      status: "running" as const,
      requestedAt: "2026-06-01T01:00:00.000Z",
      startedAt: "2026-06-01T01:00:00.000Z",
      completedAt: null,
      assistantMessageId: null,
    };
    const steered = {
      ...thread("steered", true),
      latestRun: run,
      latestUserMessageAt: "2026-06-01T03:00:00.000Z",
    };
    const sentBetween = {
      ...thread("sent-between", true),
      latestRun: { ...run, requestedAt: "2026-06-01T02:00:00.000Z" },
      latestUserMessageAt: "2026-06-01T02:00:00.000Z",
    };
    expect(sortWorkingThreadsBySend([sentBetween, steered]).map((thread) => thread.id)).toEqual([
      "steered",
      "sent-between",
    ]);
  });
});

describe("Needs you", () => {
  const now = "2026-06-01T12:00:00.000Z";
  const run = (status: "completed" | "failed", completedAt: string) => ({
    runId: RunId.make(`run:${completedAt}`),
    status,
    requestedAt: "2026-06-01T00:00:00.000Z",
    startedAt: "2026-06-01T00:00:00.000Z",
    completedAt,
    assistantMessageId: null,
  });
  function failed(
    id: string,
    completedAt: string,
    snooze: { readonly snoozedAt: string; readonly snoozedUntil: string } | null = null,
    lastErrorClass: "usage_limit" | null = null,
  ) {
    return {
      ...thread(id, false),
      updatedAt: completedAt,
      settledOverride: null,
      snoozedAt: snooze?.snoozedAt ?? null,
      snoozedUntil: snooze?.snoozedUntil ?? null,
      latestRun: run("failed", completedAt),
      runtime: {
        status: "failed" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "boom",
        lastErrorClass,
        updatedAt: completedAt,
      },
    };
  }

  it("lists failed and usage-limited runs until the user settles, snoozes, or retries them", () => {
    const failure = failed("failed", "2026-06-01T10:00:00.000Z");
    expect(threadNeedsYouReason(failure, { now })).toBe("failed");
    const limited = failed("limited", "2026-06-01T10:00:00.000Z", null, "usage_limit");
    expect(threadNeedsYouReason(limited, { now })).toBe("limited");
    expect(threadNeedsYouReason({ ...failure, settledOverride: "settled" }, { now })).toBeNull();
    expect(
      threadNeedsYouReason(
        {
          ...failure,
          snoozedAt: "2026-06-01T11:00:00.000Z",
          snoozedUntil: "2026-06-01T13:00:00.000Z",
        },
        { now },
      ),
    ).toBeNull();
    expect(
      threadNeedsYouReason({ ...thread("retried", true), ...failedRetryFields() }, { now }),
    ).toBeNull();
    // A limit the thread resumes from by itself needs nothing from the user.
    expect(
      threadNeedsYouReason(
        {
          ...limited,
          limitRecovery: {
            runId: limited.latestRun.runId,
            resetAt: "2026-06-01T13:00:00.000Z",
            autoResume: true,
          },
        },
        { now },
      ),
    ).toBeNull();
  });

  it("says why a failed run failed in one bounded line", () => {
    const failure = failed("failed", "2026-06-01T10:00:00.000Z");
    const withError = {
      ...failure,
      runtime: { ...failure.runtime, lastError: "\u001b[31mProvider exited\u001b[0m\nstack line" },
    };
    expect(needsYouFailureSummary(withError, "failed")).toBe("Provider exited");
    expect(needsYouFailureSummary(withError, "stalled")).toBeUndefined();
    expect(
      needsYouFailureSummary(
        { ...failure, runtime: { ...failure.runtime, lastError: null } },
        "failed",
      ),
    ).toBeUndefined();
  });

  it("keeps a waiting request listed even after the thread is settled", () => {
    expect(
      threadNeedsYouReason(
        {
          ...failed("asking", "2026-06-01T10:00:00.000Z"),
          hasPendingApprovals: true,
          settledOverride: "settled",
        },
        { now },
      ),
    ).toBe("approval");
  });

  it("leaves failures of agent-started and system threads to their agents", () => {
    for (const createdBy of ["agent", "system"] as const) {
      const failure = { ...failed(createdBy, "2026-06-01T10:00:00.000Z"), createdBy };
      expect(threadNeedsYouReason(failure, { now })).toBeNull();
      const limited = {
        ...failed(`${createdBy}-limited`, "2026-06-01T10:00:00.000Z", null, "usage_limit"),
        createdBy,
      };
      expect(threadNeedsYouReason(limited, { now })).toBeNull();
      const snoozed = {
        ...failed(`${createdBy}-snoozed`, "2026-06-01T10:00:00.000Z", {
          snoozedAt: "2026-06-01T11:00:00.000Z",
          snoozedUntil: "2026-06-01T13:00:00.000Z",
        }),
        createdBy,
      };
      const result = collectNeedsYouThreads([failure, limited, snoozed], { now });
      expect([result.threads, result.later, result.nextChangeAt]).toEqual([[], [], null]);
    }
  });

  const STALL_LIMIT_MS = 10 * 60_000;
  function quiet(id: string, lastEventAt: string, stalledAfterMs: number | null = STALL_LIMIT_MS) {
    return {
      ...thread(id, true),
      updatedAt: lastEventAt,
      settledOverride: null,
      snoozedAt: null,
      snoozedUntil: null,
      ...(stalledAfterMs === null ? {} : { stalledAfterMs }),
    };
  }

  it("groups a six-hour fallback with the same reported cause in either order without joining two known causes", () => {
    const first = { ...failed("a", "2026-06-01T04:00:00.000Z"), createdBy: "agent" as const };
    const second = { ...first, id: ThreadId.make("b") };
    const row = {
      environmentId,
      threadId: first.id,
      runId: first.latestRun.runId,
      reason: "failed" as const,
      causeKey: "abc",
      passes: 2 as const,
      since: first.updatedAt,
    };
    for (const rows of [
      [first, second],
      [second, first],
    ]) {
      expect(collectAutomationRepairs(rows, [row], Date.parse(now))).toHaveLength(1);
      expect(
        collectAutomationRepairs(
          rows,
          [row, { ...row, threadId: second.id, causeKey: "different" }],
          Date.parse(now),
        ),
      ).toHaveLength(2);
    }
  });

  it("groups agent failures after two Doctor passes, scoped by machine and current run", () => {
    const first = { ...failed("a", "2026-06-01T10:00:00.000Z"), createdBy: "agent" as const };
    const second = { ...first, id: ThreadId.make("b") };
    const otherMachine = { ...first, environmentId: EnvironmentId.make("other") };
    const observations = [first, second].map((row) => ({
      environmentId,
      threadId: row.id,
      runId: row.latestRun.runId,
      reason: "failed" as const,
      causeKey: "abc",
      passes: 1 as const,
      since: row.updatedAt,
    }));
    const rows = [first, second, otherMachine];
    expect(collectAutomationRepairs(rows, observations, Date.parse(now))).toEqual([]);
    const repeated = observations.map((row) => ({ ...row, passes: 2 as const }));
    const groups = collectAutomationRepairs(rows, repeated, Date.parse(now));
    expect(groups.map((group) => group.threads.map((thread) => thread.id))).toEqual([["a", "b"]]);
    const retried = { ...first, latestRun: run("failed", "2026-06-01T11:00:00.000Z") };
    expect(
      collectAutomationRepairs(
        [retried, { ...second, settledOverride: "settled" as const }],
        repeated,
        Date.parse(now),
      ),
    ).toEqual([]);
    expect(collectNeedsYouThreads(rows, { now }).threads).toEqual([]);
  });

  it("falls back to six hours for failures and stalls, and clears a checkout after a clean observation", () => {
    const old = "2026-06-01T06:00:00.000Z";
    const failure = { ...failed("a", old), createdBy: "agent" as const };
    const stall = { ...quiet("b", old), createdBy: "agent" as const };
    const checkout = {
      ...failure,
      id: ThreadId.make("c"),
      runtime: null,
      latestRun: run("completed", old),
      worktreePath: "/work",
    };
    const rows = [failure, stall, checkout];
    const work = [
      {
        environmentId,
        threadId: checkout.id,
        runId: checkout.latestRun.runId,
        since: old,
        reason: "unlanded" as const,
        causeKey: "unlanded",
        passes: 1 as const,
      },
    ];
    expect(collectAutomationRepairs(rows, work, Date.parse(now) - 1)).toEqual([]);
    expect(
      collectAutomationRepairs(rows, work, Date.parse(now))
        .map((x) => x.reason)
        .sort(),
    ).toEqual(["failed", "stalled", "unlanded"]);
    expect(collectAutomationRepairs([checkout], [], Date.parse(now))).toEqual([]);
  });

  it("lists a working thread the user started once it has been quiet for the stall limit", () => {
    const justUnder = quiet("under", "2026-06-01T11:50:00.001Z");
    expect(threadNeedsYouReason(justUnder, { now })).toBeNull();
    const atLimit = quiet("at-limit", "2026-06-01T11:50:00.000Z");
    expect(threadNeedsYouReason(atLimit, { now })).toBe("stalled");
    // The next event clears it.
    expect(
      threadNeedsYouReason({ ...atLimit, updatedAt: "2026-06-01T11:59:00.000Z" }, { now }),
    ).toBeNull();
    // Off when the user turned the Stalled state off.
    expect(
      threadNeedsYouReason(quiet("off", "2026-06-01T08:00:00.000Z", null), { now }),
    ).toBeNull();
    const result = collectNeedsYouThreads([justUnder, atLimit], { now });
    expect(result.threads.map((entry) => entry.id)).toEqual(["at-limit"]);
    // A stalled thread has waited since its last event, which is the time its row shows.
    expect(result.sinceOf(atLimit)).toBe(Date.parse("2026-06-01T11:50:00.000Z"));
    expect(result.nextChangeAt).toBe(Date.parse("2026-06-01T12:00:00.001Z"));
  });

  it("never reads a waiting, queued, or snoozed thread as stalled", () => {
    const stale = "2026-06-01T08:00:00.000Z";
    const waiting = { ...quiet("waiting", stale), blockedOnThreadWait: true };
    const base = quiet("queued", stale);
    const queued = { ...base, runtime: { ...base.runtime!, status: "queued" as const } };
    const snoozed = {
      ...quiet("snoozed", stale),
      snoozedAt: "2026-06-01T11:00:00.000Z",
      snoozedUntil: "2026-06-01T13:00:00.000Z",
    };
    for (const entry of [waiting, queued, snoozed]) {
      expect(threadNeedsYouReason(entry, { now })).toBeNull();
    }
    expect(collectNeedsYouThreads([snoozed], { now }).nextChangeAt).toBe(
      Date.parse("2026-06-01T13:00:00.000Z"),
    );
  });

  it("leaves stalls of agent-started and system threads to their agents", () => {
    for (const createdBy of ["agent", "system"] as const) {
      const stalled = { ...quiet(createdBy, "2026-06-01T08:00:00.000Z"), createdBy };
      expect(threadNeedsYouReason(stalled, { now })).toBeNull();
      const soon = { ...quiet(`${createdBy}-soon`, "2026-06-01T11:55:00.000Z"), createdBy };
      const result = collectNeedsYouThreads([stalled, soon], { now });
      expect([result.threads, result.later, result.nextChangeAt]).toEqual([[], [], null]);
    }
  });

  it("still lists an agent-started thread that asks the user something", () => {
    const asking = {
      ...failed("agent-asking", "2026-06-01T10:00:00.000Z"),
      createdBy: "agent" as const,
      hasPendingUserInput: true,
    };
    expect(threadNeedsYouReason(asking, { now })).toBe("input");
  });

  it("orders the longest wait first and wakes when a snoozed failure or question rejoins", () => {
    const recent = failed("recent", "2026-06-01T11:00:00.000Z");
    const oldest = failed("oldest", "2026-06-01T08:00:00.000Z");
    const snoozed = failed("snoozed", "2026-06-01T09:00:00.000Z", {
      snoozedAt: "2026-06-01T09:30:00.000Z",
      snoozedUntil: "2026-06-01T12:30:00.000Z",
    });
    const result = collectNeedsYouThreads([recent, snoozed, oldest], { now });
    expect(result.threads.map((entry) => entry.id)).toEqual(["oldest", "recent"]);
    expect(result.nextChangeAt).toBe(Date.parse("2026-06-01T12:30:00.000Z"));

    const question = {
      ...thread("question", false),
      updatedAt: "2026-06-01T11:00:00.000Z",
      settledOverride: null,
      hasPendingUserInput: true,
      pendingUserInputAt: "2026-06-01T11:00:00.000Z",
      snoozedAt: "2026-06-01T11:30:00.000Z",
      snoozedUntil: "2026-06-01T12:15:00.000Z",
    };
    const withQuestion = collectNeedsYouThreads([recent, snoozed, question], { now });
    expect(withQuestion.threads.map((entry) => entry.id)).toEqual(["recent"]);
    expect(withQuestion.nextChangeAt).toBe(Date.parse("2026-06-01T12:15:00.000Z"));
    expect(threadNeedsYouReason(question, { now: "2026-06-01T12:20:00.000Z" })).toBe("input");
  });
  it("keeps a thread put off for later only until it starts a new wait", () => {
    const putOff = {
      ...failed("put-off", "2026-06-01T09:00:00.000Z"),
      laterAt: "2026-06-01T09:30:00.000Z",
    };
    // Put off before this failure, so the failure is a new wait.
    const failedAgain = {
      ...failed("failed-again", "2026-06-01T10:00:00.000Z"),
      laterAt: "2026-06-01T09:30:00.000Z",
    };
    const result = collectNeedsYouThreads([failedAgain, putOff], { now });
    expect(result.threads.map((entry) => entry.id)).toEqual(["failed-again"]);
    expect(result.later.map((entry) => entry.id)).toEqual(["put-off"]);
  });

  it("orders by reason class (blocked, failed, stalled, review), oldest first within each class", () => {
    const oldReview = {
      ...thread("old-review", false),
      updatedAt: "2026-06-01T07:00:00.000Z",
      settledOverride: null,
      snoozedAt: null,
      snoozedUntil: null,
      pendingGuestMessageCount: 1,
    };
    const oldStalled = quiet("old-stalled", "2026-06-01T08:00:00.000Z");
    const olderLimited = failed("older-limited", "2026-06-01T08:30:00.000Z", null, "usage_limit");
    const newerFailed = failed("newer-failed", "2026-06-01T09:00:00.000Z");
    const olderInput = {
      ...thread("older-input", false),
      updatedAt: "2026-06-01T10:00:00.000Z",
      settledOverride: null,
      snoozedAt: null,
      snoozedUntil: null,
      hasPendingUserInput: true,
    };
    const newerApproval = {
      ...thread("newer-approval", false),
      updatedAt: "2026-06-01T11:00:00.000Z",
      settledOverride: null,
      snoozedAt: null,
      snoozedUntil: null,
      hasPendingApprovals: true,
    };
    const result = collectNeedsYouThreads(
      [oldReview, oldStalled, newerFailed, olderLimited, newerApproval, olderInput],
      { now },
    );
    expect(result.threads.map((entry) => entry.id)).toEqual([
      "older-input",
      "newer-approval",
      "older-limited",
      "newer-failed",
      "old-stalled",
      "old-review",
    ]);
    expect(result.threads.map((entry) => result.reasonOf(entry))).toEqual([
      "input",
      "approval",
      "limited",
      "failed",
      "stalled",
      "request",
    ]);
    expect(result.reasonOf({ ...thread("idle", false), ...failedRetryFields() })).toBeNull();
    expect(NEEDS_YOU_REASON_CLASSES).toEqual(["blocked", "failed", "stalled", "review"]);
    expect(
      (["approval", "input", "failed", "limited", "stalled", "request"] as const).map(
        needsYouReasonClass,
      ),
    ).toEqual(["blocked", "blocked", "failed", "failed", "stalled", "review"]);

    // Put-off threads follow the same reason-class then age order.
    const laterAt = "2026-06-01T11:30:00.000Z";
    const laterResult = collectNeedsYouThreads(
      [
        { ...oldReview, laterAt },
        { ...oldStalled, laterAt },
        { ...newerFailed, laterAt },
        { ...newerApproval, laterAt },
      ],
      { now },
    );
    expect(laterResult.later.map((entry) => entry.id)).toEqual([
      "newer-approval",
      "newer-failed",
      "old-stalled",
      "old-review",
    ]);
  });
});

describe("nextNeedsYouThread", () => {
  it("walks Needs you in order and wraps, starting at the longest wait from elsewhere", () => {
    const list = [thread("a", false), thread("b", false), thread("c", false)];
    const at = (id: string | null) =>
      nextNeedsYouThread(list, id === null ? null : { environmentId, threadId: id })?.id ?? null;
    expect([at(null), at("a"), at("b"), at("c"), at("elsewhere")]).toEqual([
      "a",
      "b",
      "c",
      "a",
      "a",
    ]);
    expect(nextNeedsYouThread([list[0]!], { environmentId, threadId: "a" })).toBeNull();
  });
});

function failedRetryFields() {
  return {
    updatedAt: "2026-06-01T11:00:00.000Z",
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
  };
}
