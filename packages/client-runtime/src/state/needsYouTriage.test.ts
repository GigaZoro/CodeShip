import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { collectNeedsYouThreads } from "./threadInbox.ts";
import {
  collectFinishedNotSeen,
  countNeedsYouBadge,
  createPresenceTracker,
  emptyBlockedMinutesLog,
  mergeBlockedMinutesLogs,
  needsYouBlockedEpisodes,
  pruneBlockedMinutesLog,
  recordNeedsYouBlockedSnapshot,
  selectBlockedMinutesByDay,
  summarizeWhileAway,
  WHILE_AWAY_MIN_MS,
} from "./needsYouTriage.ts";

const environmentId = EnvironmentId.make("environment-1");
const now = "2026-06-01T12:00:00.000Z";

function shell(
  id: string,
  options: {
    readonly createdBy?: "user" | "agent" | "system";
    readonly run?: "completed" | "failed";
    readonly completedAt?: string;
    readonly lastVisitedAt?: string | null;
    readonly runId?: string;
    readonly requestedAt?: string;
  } = {},
) {
  const completedAt = options.completedAt ?? "2026-06-01T10:00:00.000Z";
  const failed = options.run === "failed";
  return {
    id: ThreadId.make(id),
    environmentId,
    createdBy: options.createdBy ?? ("user" as "user" | "agent" | "system"),
    archivedAt: null as string | null,
    deletedAt: null as string | null,
    updatedAt: completedAt,
    settledOverride: null as "settled" | "active" | null,
    snoozedAt: null as string | null,
    snoozedUntil: null as string | null,
    laterAt: null as string | null,
    limitRecovery: null as {
      readonly runId: RunId;
      readonly resetAt: string;
      readonly autoResume: boolean;
    } | null,
    notificationLevel: undefined,
    lastVisitedAt:
      options.lastVisitedAt === undefined ? "2026-06-01T09:00:00.000Z" : options.lastVisitedAt,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    source: { pendingRuntimeRequest: null },
    latestRun: {
      runId: RunId.make(options.runId ?? `${id}-run`),
      status: failed ? ("failed" as const) : ("completed" as const),
      requestedAt: options.requestedAt ?? "2026-06-01T08:00:00.000Z",
      startedAt: options.requestedAt ?? "2026-06-01T08:00:00.000Z",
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

describe("countNeedsYouBadge", () => {
  it("never counts failed scheduled or agent-started runs, nor finished results", () => {
    const threads = [
      shell("user-failed", { run: "failed" }),
      shell("scheduled-failed", { run: "failed", createdBy: "agent" }),
      shell("system-failed", { run: "failed", createdBy: "system" }),
      shell("finished-unseen"),
    ];
    const needsYou = collectNeedsYouThreads(threads, { now });
    expect(countNeedsYouBadge(needsYou.threads)).toBe(1);
    expect(needsYou.threads.map((thread) => thread.id)).toEqual(["user-failed"]);
    expect(collectFinishedNotSeen(threads, { now }).map((thread) => thread.id)).toEqual([
      "finished-unseen",
    ]);
  });

  it("stays consistent with reason-class ordering and excludes later threads", () => {
    const review = {
      ...shell("old-review", { completedAt: "2026-06-01T07:00:00.000Z" }),
      pendingGuestMessageCount: 1,
    };
    const failed = shell("failed", { run: "failed", completedAt: "2026-06-01T09:00:00.000Z" });
    const approval = {
      ...shell("approval", { completedAt: "2026-06-01T11:00:00.000Z" }),
      hasPendingApprovals: true,
    };
    const putOff = {
      ...shell("put-off", { run: "failed", completedAt: "2026-06-01T08:00:00.000Z" }),
      laterAt: "2026-06-01T08:30:00.000Z",
    };
    const needsYou = collectNeedsYouThreads([review, failed, approval, putOff], { now });
    expect(needsYou.threads.map((thread) => thread.id)).toEqual([
      "approval",
      "failed",
      "old-review",
    ]);
    expect(countNeedsYouBadge(needsYou.threads)).toBe(3);
    expect(
      summarizeWhileAway({
        threads: [review, failed, approval, putOff],
        needsYou: needsYou.threads,
        finishedNotSeen: [],
        away: {
          since: Date.parse("2026-06-01T06:00:00.000Z"),
          until: Date.parse(now),
        },
      }).blocked,
    ).toBe(3);
  });
});

describe("collectFinishedNotSeen", () => {
  it("lists the user's threads that finished after their last visit, newest first", () => {
    const older = shell("older", { completedAt: "2026-06-01T10:00:00.000Z" });
    const newer = shell("newer", { completedAt: "2026-06-01T11:00:00.000Z" });
    const seen = shell("seen", { lastVisitedAt: "2026-06-01T11:30:00.000Z" });
    const agent = shell("agent", { createdBy: "agent" });
    const failed = shell("failed", { run: "failed" });
    const settled = { ...shell("settled"), settledOverride: "settled" as const };
    const archived = { ...shell("archived"), archivedAt: "2026-06-01T11:00:00.000Z" };
    const snoozed = {
      ...shell("snoozed"),
      snoozedAt: "2026-06-01T11:00:00.000Z",
      snoozedUntil: "2026-06-01T13:00:00.000Z",
    };
    expect(
      collectFinishedNotSeen([older, seen, agent, failed, settled, archived, snoozed, newer], {
        now,
      }).map((thread) => thread.id),
    ).toEqual(["newer", "older"]);
  });

  it("falls back to the client's own visits on servers that do not record them", () => {
    const legacy = { ...shell("legacy"), lastVisitedAt: undefined };
    expect(collectFinishedNotSeen([legacy], { now })).toEqual([]);
    expect(collectFinishedNotSeen([legacy], { now, locallyUnread: () => true })).toEqual([legacy]);
  });
});

describe("summarizeWhileAway", () => {
  it("counts what is blocked, and what finished or recovered by itself while the user was away", () => {
    const away = {
      since: Date.parse("2026-06-01T09:30:00.000Z"),
      until: Date.parse("2026-06-01T11:45:00.000Z"),
    };
    const blocked = shell("blocked", { run: "failed" });
    const finishedAway = shell("finished-away", { completedAt: "2026-06-01T10:00:00.000Z" });
    const finishedBefore = {
      ...shell("finished-before", { completedAt: "2026-06-01T09:15:00.000Z" }),
      lastVisitedAt: "2026-06-01T09:00:00.000Z",
    };
    // Hit a limit before the user left, then continued by itself and finished.
    const recovered = {
      ...shell("recovered", {
        runId: "continuation",
        requestedAt: "2026-06-01T10:30:00.000Z",
        completedAt: "2026-06-01T11:00:00.000Z",
      }),
      limitRecovery: {
        runId: RunId.make("limited"),
        resetAt: "2026-06-01T10:30:00.000Z",
        autoResume: true,
      },
    };
    // Finished after the user came back: they were there to see it.
    const finishedAfterReturn = shell("finished-after-return", {
      completedAt: "2026-06-01T11:50:00.000Z",
    });
    // A limit that reset long before the user left; a later run is just a new run.
    const oldLimit = {
      ...shell("old-limit", {
        runId: "reply",
        requestedAt: "2026-06-01T10:30:00.000Z",
        completedAt: "2026-06-01T10:40:00.000Z",
      }),
      limitRecovery: {
        runId: RunId.make("limited-last-week"),
        resetAt: "2026-05-25T10:00:00.000Z",
        autoResume: true,
      },
    };
    // The user chose to resume by hand, so nothing recovered by itself.
    const manual = {
      ...shell("manual", {
        runId: "manual-run",
        requestedAt: "2026-06-01T10:30:00.000Z",
        completedAt: "2026-06-01T10:40:00.000Z",
        lastVisitedAt: "2026-06-01T11:00:00.000Z",
      }),
      limitRecovery: {
        runId: RunId.make("manual-limited"),
        resetAt: "2026-06-01T10:00:00.000Z",
        autoResume: false,
      },
    };
    const stillLimited = {
      ...shell("still-limited", { runId: "limited-2", lastVisitedAt: "2026-06-01T11:30:00.000Z" }),
      limitRecovery: {
        runId: RunId.make("limited-2"),
        resetAt: "2026-06-01T13:00:00.000Z",
        autoResume: true,
      },
    };
    const threads = [
      blocked,
      finishedAway,
      finishedBefore,
      recovered,
      stillLimited,
      finishedAfterReturn,
      oldLimit,
      manual,
    ];
    const needsYou = collectNeedsYouThreads(threads, { now });
    expect(
      summarizeWhileAway({
        threads,
        needsYou: needsYou.threads,
        finishedNotSeen: collectFinishedNotSeen(threads, { now }),
        away,
      }),
    ).toEqual({ blocked: 1, finished: 2, recovered: 1 });
  });
});

describe("createPresenceTracker", () => {
  function tracker(stored: number | null) {
    let clock = 0;
    const saved: number[] = [];
    const presence = createPresenceTracker({
      now: () => clock,
      load: () => stored,
      save: (at) => saved.push(at),
    });
    return {
      presence,
      saved,
      at: (ms: number) => {
        clock = ms;
      },
    };
  }

  it("starts the strip on the first presence after at least 15 minutes away", () => {
    const { presence, at } = tracker(null);
    at(1_000);
    presence.present();
    expect(presence.getAway()).toBeNull();
    at(2_000);
    presence.left();
    at(2_000 + WHILE_AWAY_MIN_MS - 1);
    presence.present();
    expect(presence.getAway()).toBeNull();
    at(2_000 + 2 * WHILE_AWAY_MIN_MS);
    presence.present();
    const away = { since: 2_000 + WHILE_AWAY_MIN_MS - 1, until: 2_000 + 2 * WHILE_AWAY_MIN_MS };
    expect(presence.getAway()).toEqual(away);
    const shown = presence.getAway();
    at(2_000 + 2 * WHILE_AWAY_MIN_MS + 1_000);
    presence.present();
    expect(presence.getAway()).toBe(shown);
    // Away again before catching up: the strip keeps counting from the first absence.
    at(2_000 + 4 * WHILE_AWAY_MIN_MS);
    presence.present();
    expect(presence.getAway()).toEqual({ since: away.since, until: 2_000 + 4 * WHILE_AWAY_MIN_MS });
  });

  it("measures from the stored presence across restarts, and caught up clears it", () => {
    const { presence, at, saved } = tracker(5_000);
    let changes = 0;
    presence.subscribe(() => changes++);
    at(5_000 + WHILE_AWAY_MIN_MS);
    presence.present();
    expect(presence.getAway()).toEqual({ since: 5_000, until: 5_000 + WHILE_AWAY_MIN_MS });
    presence.caughtUp();
    expect([presence.getAway(), changes]).toEqual([null, 2]);
    expect(saved).toEqual([5_000 + WHILE_AWAY_MIN_MS]);
  });
});

describe("selectBlockedMinutesByDay", () => {
  const utc = (iso: string) => Date.parse(iso);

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

    const summary = selectBlockedMinutesByDay({
      threads: [approval, question, failed, stalled, reviewLater],
      now: refNow,
      timeZone: "utc",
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

    const withoutLater = selectBlockedMinutesByDay({
      threads: [approval, question, failed, stalled, reviewLater],
      now: refNow,
      timeZone: "utc",
      includeLater: false,
    });
    expect(withoutLater.today.byClass.review).toBe(0);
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

  it("ignores invalid, non-positive, inverted, and future portions of intervals and clips to windowDays", () => {
    const refNow = "2026-12-20T12:00:00.000Z";
    const summary = selectBlockedMinutesByDay({
      now: refNow,
      timeZone: "utc",
      windowDays: 3,
      intervals: [
        { reasonClass: "blocked", since: 0, until: utc(refNow) },
        { reasonClass: "blocked", since: Number.NaN, until: utc(refNow) },
        {
          reasonClass: "blocked",
          since: utc("2026-12-20T11:00:00.000Z"),
          until: utc("2026-12-20T10:00:00.000Z"),
        },
        // Spans before the 3-day window (Dec 18..Dec 20) and past `now`: clipped to both ends.
        {
          reasonClass: "review",
          since: utc("2026-12-17T22:00:00.000Z"),
          until: utc("2026-12-20T15:00:00.000Z"),
        },
      ],
    });

    expect(summary.days.map((d) => [d.day, d.byClass.review])).toEqual([
      ["2026-12-20", 720],
      ["2026-12-19", 1440],
      ["2026-12-18", 1440],
    ]);
  });
});

describe("blocked minutes episode log", () => {
  const utc = (iso: string) => Date.parse(iso);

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
    const first = recordNeedsYouBlockedSnapshot({
      log: emptyBlockedMinutesLog(),
      activeEpisodes: needsYouBlockedEpisodes(needsYou, utc("2026-12-20T10:05:00.000Z")),
      previouslyActiveKeys: new Set(),
      nowMs: utc("2026-12-20T10:05:00.000Z"),
      timeZone: "utc",
    });
    expect(first.changed).toBe(true);
    expect(first.log.recordedSince).toBe("2026-12-20");

    // Thread resolves at 10:12: disappearing from activeKeys stamps its final `until`.
    const resolved = recordNeedsYouBlockedSnapshot({
      log: first.log,
      activeEpisodes: [],
      previouslyActiveKeys: first.activeKeys,
      nowMs: utc("2026-12-20T10:12:00.000Z"),
      timeZone: "utc",
    });

    // A second tab observed the same wait until 10:10; merging takes max `until` without doubling.
    const tab2 = recordNeedsYouBlockedSnapshot({
      log: emptyBlockedMinutesLog(),
      activeEpisodes: needsYouBlockedEpisodes(needsYou, utc("2026-12-20T10:10:00.000Z")),
      previouslyActiveKeys: new Set(),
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
    });
    expect(summary.today).toEqual({
      day: "2026-12-20",
      total: 12,
      byClass: { blocked: 12, failed: 0, stalled: 0, review: 0 },
    });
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
      previouslyActiveKeys: new Set(),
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
      previouslyActiveKeys: new Set(),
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
