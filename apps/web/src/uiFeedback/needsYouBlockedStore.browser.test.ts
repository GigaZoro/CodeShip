import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { selectBlockedMinutesByDay } from "@t3tools/client-runtime/state/needs-you-blocked-minutes";
import { collectNeedsYouThreads } from "@t3tools/client-runtime/state/thread-inbox";
import * as DateTime from "effect/DateTime";
import { assert, describe, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { clearUiCaptures } from "./captureStore";
import {
  BLOCKED_MINUTES_STORAGE_KEY,
  clearBlockedMinutes,
  flushBlockedMinutes,
  hasBlockedMinutesData,
  observeNeedsYouBlocked,
  readBlockedMinutesLog,
  reconcileBlockedMinutesFromStorage,
  resetBlockedMinutesForTests,
  syncBlockedMinutesForExport,
} from "./needsYouBlockedStore";
import { buildUiFeedbackMarkdown } from "./uiFeedbackExport";
import { clearUsageCounters } from "./usageCounters";

const environmentId = EnvironmentId.make("environment-1");
const baseNow = new Date(2026, 11, 20, 12, 0, 0);

function blockedTest(): Disposable {
  resetBlockedMinutesForTests();
  const timers = fakeTimers();
  vi.setSystemTime(baseNow);
  return {
    [Symbol.dispose]() {
      resetBlockedMinutesForTests();
      timers[Symbol.dispose]();
    },
  };
}

function approvalThread(id: string, createdAt: Date) {
  const iso = createdAt.toISOString();
  return {
    id: ThreadId.make(id),
    environmentId,
    createdBy: "user" as const,
    updatedAt: iso,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    laterAt: null,
    hasPendingApprovals: true,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    latestRun: {
      runId: RunId.make(`${id}-run`),
      status: "running" as const,
      requestedAt: iso,
      startedAt: iso,
      completedAt: null,
      assistantMessageId: null,
    },
    runtime: {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      lastErrorClass: null,
      updatedAt: iso,
    },
    source: {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`req-${id}`),
        kind: "command" as const,
        createdAt: DateTime.makeUnsafe(iso),
      },
    },
  };
}

describe("needsYouBlockedStore", () => {
  it("tracks open waits through export and closes them when resolved", async () => {
    using _test = blockedTest();
    const start = new Date(2026, 11, 20, 11, 45, 0);
    const thread = approvalThread("a", start);
    const waiting = collectNeedsYouThreads([thread], { now: baseNow.toISOString() });

    observeNeedsYouBlocked(waiting, baseNow);
    const tenMinutesLater = new Date(2026, 11, 20, 12, 10, 0);
    const exported = syncBlockedMinutesForExport(tenMinutesLater);
    const midSummary = selectBlockedMinutesByDay({
      intervals: Object.values(exported.episodes),
      archivedMs: exported.archivedMs,
      now: tenMinutesLater.getTime(),
      timeZone: "local",
      recordedSince: exported.recordedSince,
      clearedAtMs: exported.clearedAtMs,
    });
    assert.strictEqual(midSummary.today.byClass.blocked, 25);

    const resolvedAt = new Date(2026, 11, 20, 12, 15, 0);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([], { now: resolvedAt.toISOString() }),
      resolvedAt,
    );
    flushBlockedMinutes(resolvedAt);

    const checkAt = new Date(2026, 11, 20, 12, 30, 0);
    const finalLog = syncBlockedMinutesForExport(checkAt);
    const finalSummary = selectBlockedMinutesByDay({
      intervals: Object.values(finalLog.episodes),
      archivedMs: finalLog.archivedMs,
      now: checkAt.getTime(),
      timeZone: "local",
      recordedSince: finalLog.recordedSince,
      clearedAtMs: finalLog.clearedAtMs,
    });
    assert.strictEqual(finalSummary.today.byClass.blocked, 30);

    await clearUiCaptures();
    clearUsageCounters();
    const markdown = await buildUiFeedbackMarkdown(checkAt);
    assert.include(markdown, "## Needs you blocked minutes");
    assert.include(
      markdown,
      "- Today (2026-12-20): 30.0 min (`blocked` 30.0, `failed` 0.0, `stalled` 0.0, `review` 0.0)",
    );
  });

  it("never writes back to localStorage on a cross-tab storage event while waits are open", () => {
    using _test = blockedTest();
    const start = new Date(2026, 11, 20, 11, 50, 0);
    const thread = approvalThread("open-wait", start);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread], { now: baseNow.toISOString() }),
      baseNow,
    );
    flushBlockedMinutes(baseNow);
    const before = localStorage.getItem(BLOCKED_MINUTES_STORAGE_KEY);

    using setItem = vi.spyOn(Storage.prototype, "setItem");
    const fiveMinutesLater = new Date(2026, 11, 20, 12, 5, 0);
    reconcileBlockedMinutesFromStorage(fiveMinutesLater);

    assert.strictEqual(setItem.mock.calls.length, 0);
    assert.strictEqual(localStorage.getItem(BLOCKED_MINUTES_STORAGE_KEY), before);
  });

  it("clamps still-waiting threads after Clear so pre-clear minutes never return", async () => {
    using _test = blockedTest();
    const yesterday = new Date(2026, 11, 19, 9, 0, 0);
    const oldThread = approvalThread("since-yesterday", yesterday);

    observeNeedsYouBlocked(
      collectNeedsYouThreads([oldThread], { now: baseNow.toISOString() }),
      baseNow,
    );
    flushBlockedMinutes(baseNow);
    assert.strictEqual(hasBlockedMinutesData(readBlockedMinutesLog()), true);

    clearBlockedMinutes(baseNow);
    assert.strictEqual(hasBlockedMinutesData(readBlockedMinutesLog()), false);

    // The thread is still waiting 5 minutes after Clear with NO further observe call:
    // export still records the 5 post-clear minutes and never revives yesterday.
    const fivePast = new Date(2026, 11, 20, 12, 5, 0);
    const exported = syncBlockedMinutesForExport(fivePast);
    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(exported.episodes),
      archivedMs: exported.archivedMs,
      now: fivePast.getTime(),
      timeZone: "local",
      recordedSince: exported.recordedSince,
      clearedAtMs: exported.clearedAtMs,
    });
    assert.strictEqual(exported.recordedSince, "2026-12-20");
    assert.deepStrictEqual(summary.days, [
      {
        day: "2026-12-20",
        total: 5,
        byClass: { blocked: 5, failed: 0, stalled: 0, review: 0 },
      },
    ]);

    await clearUiCaptures();
    clearUsageCounters();
    const markdown = await buildUiFeedbackMarkdown(fivePast);
    assert.include(markdown, "Recorded by local day since 2026-12-20;");
    assert.notInclude(markdown, "2026-12-19");
  });

  it("records post-clear minutes when an open wait resolves after Clear with no export in between", () => {
    using _test = blockedTest();
    const yesterday = new Date(2026, 11, 19, 9, 0, 0);
    const oldThread = approvalThread("resolves-after-clear", yesterday);

    observeNeedsYouBlocked(
      collectNeedsYouThreads([oldThread], { now: baseNow.toISOString() }),
      baseNow,
    );
    flushBlockedMinutes(baseNow);
    clearBlockedMinutes(baseNow);

    // 5 minutes after Clear, the thread leaves Needs you with no intermediate observe or export.
    const fivePast = new Date(2026, 11, 20, 12, 5, 0);
    observeNeedsYouBlocked(collectNeedsYouThreads([], { now: fivePast.toISOString() }), fivePast);
    flushBlockedMinutes(fivePast);

    const log = readBlockedMinutesLog();
    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(log.episodes),
      archivedMs: log.archivedMs,
      now: fivePast.getTime(),
      timeZone: "local",
      recordedSince: log.recordedSince,
      clearedAtMs: log.clearedAtMs,
    });
    assert.strictEqual(log.recordedSince, "2026-12-20");
    assert.deepStrictEqual(summary.days, [
      {
        day: "2026-12-20",
        total: 5,
        byClass: { blocked: 5, failed: 0, stalled: 0, review: 0 },
      },
    ]);
  });

  it("keeps tracking open waits for export and resolution after another tab clears", () => {
    using _test = blockedTest();
    const yesterday = new Date(2026, 11, 19, 9, 0, 0);
    const openThread = approvalThread("stays-open", yesterday);
    const resolvingThread = approvalThread("resolves-later", yesterday);

    observeNeedsYouBlocked(
      collectNeedsYouThreads([openThread, resolvingThread], { now: baseNow.toISOString() }),
      baseNow,
    );
    flushBlockedMinutes(baseNow);

    // Another tab clears at 12:00 and this tab handles the storage event without writing.
    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({
        recordedSince: null,
        clearedAtMs: baseNow.getTime(),
        episodes: {},
        archivedMs: {},
      }),
    );
    reconcileBlockedMinutesFromStorage(baseNow);

    // At 12:05 (no observe yet), export records 5 post-clear minutes for each open wait (10 min total).
    const fivePast = new Date(2026, 11, 20, 12, 5, 0);
    const midLog = syncBlockedMinutesForExport(fivePast);
    const midSummary = selectBlockedMinutesByDay({
      intervals: Object.values(midLog.episodes),
      archivedMs: midLog.archivedMs,
      now: fivePast.getTime(),
      timeZone: "local",
      recordedSince: midLog.recordedSince,
      clearedAtMs: midLog.clearedAtMs,
    });
    assert.strictEqual(midLog.recordedSince, "2026-12-20");
    assert.strictEqual(midSummary.today.byClass.blocked, 10);

    // Another tab clears again at 12:05, then resolvingThread resolves at 12:10 with no export in between.
    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({
        recordedSince: null,
        clearedAtMs: fivePast.getTime(),
        episodes: {},
        archivedMs: {},
      }),
    );
    reconcileBlockedMinutesFromStorage(fivePast);

    const tenPast = new Date(2026, 11, 20, 12, 10, 0);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([openThread], { now: tenPast.toISOString() }),
      tenPast,
    );
    flushBlockedMinutes(tenPast);

    const endLog = readBlockedMinutesLog();
    const endSummary = selectBlockedMinutesByDay({
      intervals: Object.values(endLog.episodes),
      archivedMs: endLog.archivedMs,
      now: tenPast.getTime(),
      timeZone: "local",
      recordedSince: endLog.recordedSince,
      clearedAtMs: endLog.clearedAtMs,
    });
    // Both openThread (still open) and resolvingThread (just closed) have 5 post-clear minutes each.
    assert.strictEqual(endSummary.today.byClass.blocked, 10);
  });

  it("merges concurrent tabs and discards stale recordedSince when another tab clears", () => {
    using _test = blockedTest();
    const start = new Date(2026, 11, 20, 11, 0, 0);
    const thread = approvalThread("shared", start);
    const key = `${environmentId}:shared|blocked|${start.getTime()}`;

    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({
        recordedSince: "2026-12-01",
        clearedAtMs: null,
        episodes: {
          [key]: {
            reasonClass: "blocked",
            since: start.getTime(),
            until: new Date(2026, 11, 20, 11, 40, 0).getTime(),
          },
        },
        archivedMs: {},
      }),
    );

    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread], { now: baseNow.toISOString() }),
      baseNow,
    );
    flushBlockedMinutes(baseNow);
    assert.strictEqual(readBlockedMinutesLog().recordedSince, "2026-12-01");
    assert.strictEqual(readBlockedMinutesLog().episodes[key]?.until, baseNow.getTime());

    // Queue a pending observation at 12:02, while another tab cleared at 12:01.
    // Stale recordedSince ("2026-12-01") and pre-clear minutes are discarded; only [12:01, 12:02] survives.
    const atTwoPast = new Date(2026, 11, 20, 12, 2, 0);
    const secondThread = approvalThread("post-clear", new Date(2026, 11, 20, 11, 58, 0));
    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread, secondThread], { now: atTwoPast.toISOString() }),
      atTwoPast,
    );
    const clearedAt = new Date(2026, 11, 20, 12, 1, 0).getTime();
    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({
        recordedSince: null,
        clearedAtMs: clearedAt,
        episodes: {},
        archivedMs: {},
      }),
    );

    flushBlockedMinutes(new Date(2026, 11, 20, 12, 3, 0));
    const afterClear = readBlockedMinutesLog();
    assert.strictEqual(afterClear.clearedAtMs, clearedAt);
    assert.strictEqual(afterClear.recordedSince, "2026-12-20");
    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(afterClear.episodes),
      archivedMs: afterClear.archivedMs,
      now: new Date(2026, 11, 20, 12, 3, 0).getTime(),
      timeZone: "local",
      recordedSince: afterClear.recordedSince,
      clearedAtMs: afterClear.clearedAtMs,
    });
    // Both threads remain open from the 12:01 clear to the 12:03 flush -> 2 min each = 4 min total, none before 12:01.
    assert.strictEqual(summary.today.total, 4);
    assert.strictEqual(summary.last7Days.direction, "insufficient-data");
  });

  it("isolates blocked-minutes tests from stale persisted episodes left by earlier app mounts", () => {
    // Simulate an earlier browser test mounting UiFeedbackHost with a fixture Needs-You thread
    // created months ago and flushing on unmount before this test starts.
    const leakedObservedAt = new Date(2026, 11, 20, 21, 19, 0);
    const leakedThread = approvalThread("leaked-fixture", new Date("2026-03-17T19:12:28.000Z"));
    observeNeedsYouBlocked(
      collectNeedsYouThreads([leakedThread], { now: leakedObservedAt.toISOString() }),
      leakedObservedAt,
    );
    flushBlockedMinutes(leakedObservedAt);

    using _test = blockedTest();
    const start = new Date(2026, 11, 20, 11, 45, 0);
    const thread = approvalThread("clean", start);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread], { now: baseNow.toISOString() }),
      baseNow,
    );
    const tenMinutesLater = new Date(2026, 11, 20, 12, 10, 0);
    const exported = syncBlockedMinutesForExport(tenMinutesLater);
    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(exported.episodes),
      archivedMs: exported.archivedMs,
      now: tenMinutesLater.getTime(),
      timeZone: "local",
      recordedSince: exported.recordedSince,
      clearedAtMs: exported.clearedAtMs,
    });
    assert.strictEqual(summary.today.byClass.blocked, 25);
  });
});
