import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { collectNeedsYouThreads } from "@t3tools/client-runtime/state/thread-inbox";
import { selectBlockedMinutesByDay } from "@t3tools/client-runtime/state/needs-you-triage";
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
  syncBlockedMinutes,
} from "./needsYouBlockedStore";
import { buildUiFeedbackMarkdown } from "./uiFeedbackExport";
import { clearUsageCounters } from "./usageCounters";

const environmentId = EnvironmentId.make("environment-1");
const baseNow = new Date(2026, 11, 20, 12, 0, 0);

function blockedTest(): Disposable {
  const timers = fakeTimers();
  vi.setSystemTime(baseNow);
  return {
    [Symbol.dispose]() {
      clearBlockedMinutes();
      localStorage.removeItem(BLOCKED_MINUTES_STORAGE_KEY);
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
    const exported = syncBlockedMinutes(tenMinutesLater);
    const midSummary = selectBlockedMinutesByDay({
      intervals: Object.values(exported.episodes),
      archivedMs: exported.archivedMs,
      now: tenMinutesLater.getTime(),
      timeZone: "local",
      recordedSince: exported.recordedSince,
    });
    assert.strictEqual(midSummary.today.byClass.blocked, 25);

    const resolvedAt = new Date(2026, 11, 20, 12, 15, 0);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([], { now: resolvedAt.toISOString() }),
      resolvedAt,
    );
    flushBlockedMinutes(resolvedAt);

    const finalLog = syncBlockedMinutes(new Date(2026, 11, 20, 12, 30, 0));
    const finalSummary = selectBlockedMinutesByDay({
      intervals: Object.values(finalLog.episodes),
      archivedMs: finalLog.archivedMs,
      now: new Date(2026, 11, 20, 12, 30, 0).getTime(),
      timeZone: "local",
      recordedSince: finalLog.recordedSince,
    });
    assert.strictEqual(finalSummary.today.byClass.blocked, 30);

    await clearUiCaptures();
    clearUsageCounters();
    const markdown = await buildUiFeedbackMarkdown(new Date(2026, 11, 20, 12, 30, 0));
    assert.include(markdown, "## Needs you blocked minutes");
    assert.include(
      markdown,
      "- Today (2026-12-20): 30.0 min (`blocked` 30.0, `failed` 0.0, `stalled` 0.0, `review` 0.0)",
    );
  });

  it("merges concurrent tabs by max end time and does not revive pre-clear waits when another tab clears", () => {
    using _test = blockedTest();
    const start = new Date(2026, 11, 20, 11, 0, 0);
    const thread = approvalThread("shared", start);
    const key = `${environmentId}:shared|blocked|${start.getTime()}`;

    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({
        recordedSince: "2026-12-10",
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

    assert.strictEqual(readBlockedMinutesLog().recordedSince, "2026-12-10");
    assert.strictEqual(readBlockedMinutesLog().episodes[key]?.until, baseNow.getTime());
    assert.strictEqual(hasBlockedMinutesData(readBlockedMinutesLog()), true);

    // Another tab clears storage while `thread` is still in activeKeys with nothing pending:
    // syncing drops the pre-clear active key instead of reviving it.
    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({ recordedSince: null, episodes: {}, archivedMs: {} }),
    );
    const afterClear = syncBlockedMinutes(new Date(2026, 11, 20, 12, 5, 0));
    assert.strictEqual(afterClear.recordedSince, null);
    assert.deepStrictEqual(afterClear.episodes, {});
    assert.strictEqual(hasBlockedMinutesData(afterClear), false);

    // Now test clear while a second episode is pending at the same timestamp as an older flushed one.
    const flushedAt = new Date(2026, 11, 20, 12, 10, 0);
    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread], { now: flushedAt.toISOString() }),
      flushedAt,
    );
    flushBlockedMinutes(flushedAt);
    const secondThread = approvalThread("after-clear", flushedAt);
    const secondKey = `${environmentId}:after-clear|blocked|${flushedAt.getTime()}`;
    observeNeedsYouBlocked(
      collectNeedsYouThreads([thread, secondThread], { now: flushedAt.toISOString() }),
      flushedAt,
    );
    localStorage.setItem(
      BLOCKED_MINUTES_STORAGE_KEY,
      JSON.stringify({ recordedSince: null, episodes: {}, archivedMs: {} }),
    );
    flushBlockedMinutes(new Date(2026, 11, 20, 12, 12, 0));
    assert.strictEqual(readBlockedMinutesLog().episodes[key], undefined);
    assert.strictEqual(
      readBlockedMinutesLog().episodes[secondKey]?.until,
      new Date(2026, 11, 20, 12, 12, 0).getTime(),
    );
  });
});
