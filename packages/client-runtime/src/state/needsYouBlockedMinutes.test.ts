import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyBlockedMinutesLog,
  mergeBlockedMinutesLogs,
  needsYouBlockedEpisodes,
  pruneBlockedMinutesLog,
  recordNeedsYouBlockedSnapshot,
  selectBlockedMinutesByDay,
} from "./needsYouBlockedMinutes.ts";
import { collectNeedsYouThreads } from "./threadInbox.ts";

const environmentId = EnvironmentId.make("environment-1");
const utc = (iso: string) => Date.parse(iso);

function shell(
  id: string,
  options: {
    readonly run?: "completed" | "failed";
    readonly completedAt?: string;
  } = {},
) {
  const completedAt = options.completedAt ?? "2026-12-20T00:00:00.000Z";
  const failed = options.run === "failed";
  return {
    id: ThreadId.make(id),
    environmentId,
    createdBy: "user" as const,
    updatedAt: completedAt,
    settledOverride: null as "settled" | "active" | null,
    snoozedAt: null as string | null,
    snoozedUntil: null as string | null,
    laterAt: null as string | null,
    limitRecovery: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    source: { pendingRuntimeRequest: null },
    latestRun: {
      runId: RunId.make(`${id}-run`),
      status: failed ? ("failed" as const) : ("completed" as const),
      requestedAt: completedAt,
      startedAt: completedAt,
      completedAt,
      assistantMessageId: null,
    },
    runtime: failed
      ? {
          status: "failed" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: "boom",
          lastErrorClass: null,
          updatedAt: completedAt,
        }
      : null,
  };
}

describe("selectBlockedMinutesByDay", () => {
  it("computes agent-minutes per day from live threads' existing since-times, split by reason class across midnight", () => {
    const refNow = "2026-12-20T01:30:00.000Z";
    // Approval spans midnight: 30 min on Dec 19 + 90 min on Dec 20.
    const approval = {
      ...shell("approval", { completedAt: "2026-12-19T23:00:00.000Z" }),
      hasPendingApprovals: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-approval"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe("2026-12-19T23:30:00.000Z"),
        },
      },
    };
    // Question on Dec 20: 45 min, sums with approval as simultaneous agent-minutes in "blocked".
    const question = {
      ...shell("question", { completedAt: "2026-12-20T00:00:00.000Z" }),
      hasPendingUserInput: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-input"),
          kind: "user_input" as const,
          createdAt: DateTime.makeUnsafe("2026-12-20T00:45:00.000Z"),
        },
      },
    };
    // Failed run on Dec 20: 20 min.
    const failed = shell("failed", { run: "failed", completedAt: "2026-12-20T01:10:00.000Z" });
    // Stalled working thread on Dec 20: quiet since 01:00 (30 min), stall limit 10 min.
    const stalled = {
      ...shell("stalled", { completedAt: "2026-12-20T01:00:00.000Z" }),
      stalledAfterMs: 10 * 60_000,
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        lastErrorClass: null,
        updatedAt: "2026-12-20T01:00:00.000Z",
      },
    };
    // Guest request ("review") deferred to Later: 15 min on Dec 20.
    const reviewLater = {
      ...shell("review", { completedAt: "2026-12-20T01:15:00.000Z" }),
      pendingGuestMessageCount: 1,
      laterAt: "2026-12-20T01:20:00.000Z",
    };

    const needsYou = collectNeedsYouThreads([approval, question, failed, stalled, reviewLater], {
      now: refNow,
    });
    const intervals = needsYouBlockedEpisodes(needsYou, utc(refNow));
    const summary = selectBlockedMinutesByDay({
      intervals,
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-19",
    });

    expect(summary.today).toEqual({
      day: "2026-12-20",
      total: 200,
      byClass: { blocked: 135, failed: 20, stalled: 30, review: 15 },
    });
    expect(summary.days).toEqual([
      {
        day: "2026-12-20",
        total: 200,
        byClass: { blocked: 135, failed: 20, stalled: 30, review: 15 },
      },
      {
        day: "2026-12-19",
        total: 30,
        byClass: { blocked: 30, failed: 0, stalled: 0, review: 0 },
      },
    ]);
    expect(summary.last7Days).toEqual({
      from: "2026-12-14",
      to: "2026-12-20",
      total: 230,
      dailyAverage: 32.9,
      byClass: { blocked: 165, failed: 20, stalled: 30, review: 15 },
      previousTotal: null,
      deltaMinutes: null,
      deltaPercent: null,
      direction: "insufficient-data",
    });
  });

  it("computes 7-day trend directions (down, up, flat, insufficient-data) against the prior 7 days", () => {
    const refNow = "2026-12-20T18:00:00.000Z";
    const span = (
      reasonClass: "blocked" | "failed" | "stalled" | "review",
      day: string,
      minutes: number,
    ) => {
      const start = utc(`${day}T10:00:00.000Z`);
      return { reasonClass, since: start, until: start + minutes * 60_000 };
    };

    const down = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-01",
      intervals: [span("blocked", "2026-12-10", 100), span("blocked", "2026-12-18", 60)],
    });
    expect(down.last7Days).toMatchObject({
      total: 60,
      previousTotal: 100,
      deltaMinutes: -40,
      deltaPercent: -40,
      direction: "down",
    });

    const up = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-01",
      intervals: [span("failed", "2026-12-19", 30)],
    });
    expect(up.last7Days).toMatchObject({
      total: 30,
      previousTotal: 0,
      deltaMinutes: 30,
      deltaPercent: null,
      direction: "up",
    });

    const flat = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-01",
      intervals: [span("stalled", "2026-12-09", 100), span("stalled", "2026-12-19", 103)],
    });
    expect(flat.last7Days.direction).toBe("flat");

    // Recording started partway through the prior 7-day window (Dec 07..Dec 13): do not compare partial vs full week.
    const partialPrior = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-10",
      intervals: [span("blocked", "2026-12-11", 20), span("blocked", "2026-12-19", 60)],
    });
    expect(partialPrior.last7Days).toMatchObject({
      previousTotal: null,
      deltaMinutes: null,
      deltaPercent: null,
      direction: "insufficient-data",
    });
  });

  it("ignores invalid, non-positive, inverted, future, and pre-clear portions of intervals", () => {
    const refNow = "2026-12-20T12:00:00.000Z";
    const summary = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      recordedSince: "2026-12-20",
      clearedAtMs: utc("2026-12-20T10:00:00.000Z"),
      intervals: [
        { reasonClass: "blocked", since: 0, until: utc(refNow) },
        { reasonClass: "blocked", since: Number.NaN, until: utc(refNow) },
        {
          reasonClass: "blocked",
          since: utc("2026-12-20T11:00:00.000Z"),
          until: utc("2026-12-20T10:00:00.000Z"),
        },
        // Spans from yesterday past `now`: clipped to clearedAtMs (10:00) and `now` (12:00) -> 120 min.
        {
          reasonClass: "review",
          since: utc("2026-12-19T09:00:00.000Z"),
          until: utc("2026-12-20T15:00:00.000Z"),
        },
      ],
    });

    expect(summary.days).toEqual([
      {
        day: "2026-12-20",
        total: 120,
        byClass: { blocked: 0, failed: 0, stalled: 0, review: 120 },
      },
    ]);
  });
});

describe("blocked minutes episode log", () => {
  it("tracks open waits, closes resolved waits at observation time, and merges concurrent tabs without double-counting", () => {
    const approval = {
      ...shell("approval", { completedAt: "2026-12-20T10:00:00.000Z" }),
      hasPendingApprovals: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-1"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe("2026-12-20T10:00:00.000Z"),
        },
      },
    };
    const needsYou = collectNeedsYouThreads([approval], { now: "2026-12-20T10:05:00.000Z" });
    const firstEpisodes = needsYouBlockedEpisodes(needsYou, utc("2026-12-20T10:05:00.000Z"));
    const first = recordNeedsYouBlockedSnapshot({
      log: emptyBlockedMinutesLog(),
      activeEpisodes: firstEpisodes,
      previouslyActive: new Map(),
      nowMs: utc("2026-12-20T10:05:00.000Z"),
      timeZone: "utc",
    });
    expect(first.changed).toBe(true);
    expect(first.log.recordedSince).toBe("2026-12-20");

    // Thread resolves at 10:12: disappearing from previouslyActive stamps its final `until`.
    const resolved = recordNeedsYouBlockedSnapshot({
      log: first.log,
      activeEpisodes: [],
      previouslyActive: new Map(firstEpisodes.map((ep) => [ep.key, ep])),
      nowMs: utc("2026-12-20T10:12:00.000Z"),
      timeZone: "utc",
    });

    // A second tab observed the same wait until 10:10; merging takes max `until` without doubling.
    const tab2 = recordNeedsYouBlockedSnapshot({
      log: emptyBlockedMinutesLog(),
      activeEpisodes: needsYouBlockedEpisodes(needsYou, utc("2026-12-20T10:10:00.000Z")),
      previouslyActive: new Map(),
      nowMs: utc("2026-12-20T10:10:00.000Z"),
      timeZone: "utc",
    });
    const merged = mergeBlockedMinutesLogs(
      resolved.log,
      tab2.log,
      utc("2026-12-20T10:15:00.000Z"),
      { timeZone: "utc" },
    );

    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(merged.episodes),
      archivedMs: merged.archivedMs,
      now: "2026-12-20T10:15:00.000Z",
      timeZone: "utc",
      recordedSince: merged.recordedSince,
      clearedAtMs: merged.clearedAtMs,
    });
    expect(summary.today).toEqual({
      day: "2026-12-20",
      total: 12,
      byClass: { blocked: 12, failed: 0, stalled: 0, review: 0 },
    });
  });

  it("clamps still-waiting episodes to clearedAtMs and drops stale recordedSince across tabs", () => {
    const clearedAt = utc("2026-12-20T12:00:00.000Z");
    const clearedLog = emptyBlockedMinutesLog(clearedAt);
    const oldApproval = {
      ...shell("old-approval", { completedAt: "2026-12-19T09:00:00.000Z" }),
      hasPendingApprovals: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-old"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe("2026-12-19T09:00:00.000Z"),
        },
      },
    };
    const atFivePast = utc("2026-12-20T12:05:00.000Z");
    const needsYou = collectNeedsYouThreads([oldApproval], {
      now: "2026-12-20T12:05:00.000Z",
    });
    const activeEpisodes = needsYouBlockedEpisodes(needsYou, atFivePast);
    const afterClear = recordNeedsYouBlockedSnapshot({
      log: clearedLog,
      activeEpisodes,
      previouslyActive: new Map(),
      nowMs: atFivePast,
      timeZone: "utc",
    });

    // Closing a previously active wait directly against a cleared log (no stored episode yet)
    // still records its post-clear slice [clearedAt, atFivePast].
    const closedAfterClear = recordNeedsYouBlockedSnapshot({
      log: clearedLog,
      activeEpisodes: [],
      previouslyActive: new Map(activeEpisodes.map((ep) => [ep.key, ep])),
      nowMs: atFivePast,
      timeZone: "utc",
    });
    expect(
      selectBlockedMinutesByDay({
        intervals: Object.values(closedAfterClear.log.episodes),
        archivedMs: closedAfterClear.log.archivedMs,
        now: atFivePast,
        timeZone: "utc",
        recordedSince: closedAfterClear.log.recordedSince,
        clearedAtMs: closedAfterClear.log.clearedAtMs,
      }).days,
    ).toEqual([
      { day: "2026-12-20", total: 5, byClass: { blocked: 5, failed: 0, stalled: 0, review: 0 } },
    ]);

    // A second tab still on the pre-clear epoch had old recordedSince and an older archived day.
    const staleTabLog = {
      recordedSince: "2026-12-01",
      clearedAtMs: null,
      episodes: {
        [`${environmentId}:old-approval|blocked|${utc("2026-12-19T09:00:00.000Z")}`]: {
          reasonClass: "blocked" as const,
          since: utc("2026-12-19T09:00:00.000Z"),
          until: utc("2026-12-20T12:02:00.000Z"),
        },
        [`${environmentId}:done-before-clear|failed|${utc("2026-12-19T08:00:00.000Z")}`]: {
          reasonClass: "failed" as const,
          since: utc("2026-12-19T08:00:00.000Z"),
          until: utc("2026-12-20T11:30:00.000Z"),
        },
      },
      archivedMs: {
        "2026-12-10": { blocked: 600_000, failed: 0, stalled: 0, review: 0 },
      },
    };

    const merged = mergeBlockedMinutesLogs(afterClear.log, staleTabLog, atFivePast, {
      timeZone: "utc",
    });
    expect(merged.recordedSince).toBe("2026-12-20");
    expect(merged.clearedAtMs).toBe(clearedAt);
    expect(merged.archivedMs).toEqual({});
    expect(Object.keys(merged.episodes)).toEqual([
      `${environmentId}:old-approval|blocked|${utc("2026-12-19T09:00:00.000Z")}`,
    ]);

    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(merged.episodes),
      archivedMs: merged.archivedMs,
      now: atFivePast,
      timeZone: "utc",
      recordedSince: merged.recordedSince,
      clearedAtMs: merged.clearedAtMs,
    });
    expect(summary.days).toEqual([
      { day: "2026-12-20", total: 5, byClass: { blocked: 5, failed: 0, stalled: 0, review: 0 } },
    ]);
    expect(summary.last7Days.direction).toBe("insufficient-data");
  });

  it("prunes stale history and folds evicted inactive episodes into archivedMs without losing minutes", () => {
    const start1 = utc("2026-12-19T10:00:00.000Z");
    const start2 = utc("2026-12-20T10:00:00.000Z");
    const step1 = recordNeedsYouBlockedSnapshot({
      log: emptyBlockedMinutesLog(),
      activeEpisodes: [
        {
          key: "e:1|blocked|1",
          reasonClass: "blocked",
          since: start1,
          until: start1 + 10 * 60_000,
        },
      ],
      previouslyActive: new Map(),
      nowMs: start1 + 10 * 60_000,
      timeZone: "utc",
      maxEpisodes: 1,
    });
    // First episode leaves, second arrives while maxEpisodes = 1: first folds into archivedMs.
    const step2 = recordNeedsYouBlockedSnapshot({
      log: step1.log,
      activeEpisodes: [
        { key: "e:2|failed|2", reasonClass: "failed", since: start2, until: start2 + 20 * 60_000 },
      ],
      previouslyActive: new Map(),
      nowMs: start2 + 20 * 60_000,
      timeZone: "utc",
      maxEpisodes: 1,
    });

    expect(Object.keys(step2.log.episodes)).toEqual(["e:2|failed|2"]);
    const summary = selectBlockedMinutesByDay({
      intervals: Object.values(step2.log.episodes),
      archivedMs: step2.log.archivedMs,
      now: "2026-12-20T12:00:00.000Z",
      timeZone: "utc",
      recordedSince: step2.log.recordedSince,
    });
    expect(summary.days).toEqual([
      { day: "2026-12-20", total: 20, byClass: { blocked: 0, failed: 20, stalled: 0, review: 0 } },
      { day: "2026-12-19", total: 10, byClass: { blocked: 10, failed: 0, stalled: 0, review: 0 } },
    ]);

    const pruned = pruneBlockedMinutesLog(step2.log, utc("2027-03-01T12:00:00.000Z"), {
      timeZone: "utc",
      retentionDays: 60,
    });
    expect(pruned.episodes).toEqual({});
    expect(pruned.archivedMs).toEqual({});
  });
});
