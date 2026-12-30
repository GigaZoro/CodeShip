import { describe, expect, it } from "vite-plus/test";

import { aggregateLandings, underTurnCheckRegressions } from "./landingMetrics.ts";

const fixture = [
  '{"schema":1,"startedAt":"2026-11-27T23:50:00.000Z","branch":"t3/day-one-a","base":"aaaa111","head":"bbbb111","status":"landed","stage":"under-turn","releaseConfirmed":true,"durationMs":600000,"phases":{"rebase":2000,"preWaitCheck":300000,"waitForTurn":60000,"underTurnCheck":200000,"windowsCheck":180000,"push":8000,"leaseHold":230000}}',
  '{"schema":1,"startedAt":"2026-11-27T10:00:00.000Z","branch":"t3/day-one-b","base":"aaaa222","head":"bbbb222","status":"check-failed","stage":"before-wait","releaseConfirmed":null,"durationMs":300000,"phases":{"rebase":1000,"preWaitCheck":299000}}',
  "not json",
  '{"schema":3,"startedAt":"2026-11-27T11:00:00.000Z","status":"landed","durationMs":1,"phases":{}}',
  '{"schema":1,"startedAt":"2026-11-28T01:00:00.000Z","branch":"t3/day-two-a","base":"cccc111","head":"dddd111","status":"landed","stage":"under-turn","releaseConfirmed":true,"speculativeReused":true,"durationMs":400000,"phases":{"preWaitCheck":100000,"waitForTurn":10000,"speculativeCheck":90000,"push":5000,"leaseHold":20000}}',
  '{"schema":1,"startedAt":"2026-11-28T02:00:00.000Z","branch":"t3/day-two-b","base":"cccc222","head":"dddd222","status":"landed","stage":"under-turn","releaseConfirmed":true,"speculativeReused":false,"durationMs":500000,"phases":{"preWaitCheck":200000,"waitForTurn":30000,"underTurnCheck":150000,"push":5000,"leaseHold":160000}}',
  '{"schema":1,"startedAt":"2026-11-28T03:00:00.000Z","branch":"t3/day-two-c","base":"cccc333","head":"dddd333","status":"windows-check-failed","stage":"under-turn","releaseConfirmed":true,"durationMs":600000,"phases":{"preWaitCheck":300000,"waitForTurn":20000,"windowsCheck":240000,"leaseHold":250000}}',
  '{"schema":1,"startedAt":"2026-11-28T04:00:00.000Z","branch":"t3/day-two-d","base":"cccc444","head":"dddd444","status":"conflict","stage":"before-wait","releaseConfirmed":null,"durationMs":100000,"phases":{"rebase":100000}}',
].join("\n");

const noFailures = {
  "check-code": { beforeWait: 0, afterWait: 0 },
  "check-repeat": { beforeWait: 0, afterWait: 0 },
  "check-infra": { beforeWait: 0, afterWait: 0 },
  "windows-test": { beforeWait: 0, afterWait: 0 },
  "windows-infra": { beforeWait: 0, afterWait: 0 },
  conflict: { beforeWait: 0, afterWait: 0 },
  other: { beforeWait: 0, afterWait: 0 },
};

const none = { count: 0, p50Ms: null, p90Ms: null };

describe("aggregateLandings", () => {
  it("reports each UTC day's attempts, failed-check share, speculative reuse and phase percentiles", () => {
    // The JSON shape is read by later fleet tasks; change it only together with METRICS_SCHEMA.
    expect(aggregateLandings([fixture])).toEqual({
      schema: 1,
      skippedLines: 2,
      days: [
        {
          date: "2026-11-27",
          attempts: 2,
          landings: 1,
          attemptMinutes: 15,
          failedChecks: { attempts: 1, minutes: 5, share: 0.333 },
          failures: { ...noFailures, "check-infra": { beforeWait: 1, afterWait: 0 } },
          timeLost: {
            attempts: 1,
            minutes: 5,
            share: 0.333,
            byStatus: { "check-failed": { attempts: 1, minutes: 5 } },
            byStep: { unattributed: { attempts: 1, minutes: 5 } },
          },
          queueing: { minutes: 0, share: null },
          underTurnCheck: { ran: 1, mainMovedBeforeRequest: 0, failed: 0, rate: 0 },
          speculative: { skipped: {}, ran: 0, reused: 0, rate: null },
          installs: { ran: 0, skipped: 0, skipRate: null },
          testCache: { hits: 0, misses: 0, hitRate: null },
          remote: { ran: 0, refused: 0, share: null, byReason: {} },
          phases: {
            waitForTurn: { count: 1, p50Ms: 60000, p90Ms: 60000 },
            preWaitCheck: { count: 2, p50Ms: 299000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 200000, p90Ms: 200000 },
            windowsCheck: { count: 1, p50Ms: 180000, p90Ms: 180000 },
            leaseHold: { count: 1, p50Ms: 230000, p90Ms: 230000 },
            localSlotWait: none,
            checkSlotWait: none,
            turnSlotWait: none,
            testCachePublish: none,
            rebase: { count: 2, p50Ms: 1000, p90Ms: 2000 },
            preWaitWindowsCheck: none,
            remoteProbe: none,
            remoteLand: none,
          },
          underTurnCheckByScope: { scoped: none, unscoped: none },
          waitForTurnCounts: {
            count: 1,
            below2Min: 1,
            below10Min: 1,
            atMost30Min: 1,
            atMost60Min: 1,
          },
        },
        {
          date: "2026-11-28",
          attempts: 4,
          landings: 2,
          attemptMinutes: 26.7,
          failedChecks: { attempts: 1, minutes: 10, share: 0.375 },
          failures: {
            ...noFailures,
            "windows-infra": { beforeWait: 0, afterWait: 1 },
            conflict: { beforeWait: 1, afterWait: 0 },
          },
          timeLost: {
            attempts: 2,
            minutes: 11.7,
            share: 0.438,
            byStatus: {
              conflict: { attempts: 1, minutes: 1.7 },
              "windows-check-failed": { attempts: 1, minutes: 10 },
            },
            byStep: { unattributed: { attempts: 2, minutes: 11.7 } },
          },
          queueing: { minutes: 0, share: null },
          underTurnCheck: { ran: 1, mainMovedBeforeRequest: 0, failed: 0, rate: 0 },
          speculative: { skipped: {}, ran: 2, reused: 1, rate: 0.5 },
          installs: { ran: 0, skipped: 0, skipRate: null },
          testCache: { hits: 0, misses: 0, hitRate: null },
          remote: { ran: 0, refused: 0, share: null, byReason: {} },
          phases: {
            waitForTurn: { count: 3, p50Ms: 20000, p90Ms: 30000 },
            preWaitCheck: { count: 3, p50Ms: 200000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 150000, p90Ms: 150000 },
            windowsCheck: { count: 1, p50Ms: 240000, p90Ms: 240000 },
            leaseHold: { count: 3, p50Ms: 160000, p90Ms: 250000 },
            localSlotWait: none,
            checkSlotWait: none,
            turnSlotWait: none,
            testCachePublish: none,
            rebase: { count: 1, p50Ms: 100000, p90Ms: 100000 },
            preWaitWindowsCheck: none,
            remoteProbe: none,
            remoteLand: none,
          },
          underTurnCheckByScope: { scoped: none, unscoped: none },
          waitForTurnCounts: {
            count: 3,
            below2Min: 3,
            below10Min: 3,
            atMost30Min: 3,
            atMost60Min: 3,
          },
        },
      ],
    });
  });

  it("keeps the newest days, reads rotated files first, and never carries a branch or commit", () => {
    const [first, ...rest] = fixture.split("\n");
    const metrics = aggregateLandings([first!, rest.join("\n")], { days: 1 });
    expect(metrics.days.map((day) => day.date)).toEqual(["2026-11-28"]);
    expect(JSON.stringify(aggregateLandings([fixture]))).not.toMatch(/t3\/|aaaa|bbbb|cccc|dddd/);
  });

  it("reports the share of landings that ran on the landing host and why the others were refused", () => {
    const line = (fields: Record<string, unknown>) =>
      JSON.stringify({
        schema: 1,
        startedAt: "2026-11-30T00:00:00.000Z",
        durationMs: 1000,
        phases: {},
        ...fields,
      });
    const [day] = aggregateLandings([
      [
        line({ status: "landed", remote: true }),
        line({ status: "landed", remote: true }),
        line({ status: "landed", remote: true }),
        line({ status: "remote-refused", remote: false, remoteFallback: "ssh-auth" }),
        line({ status: "landed" }),
      ].join("\n"),
    ]).days;
    expect(day?.remote).toEqual({ ran: 3, refused: 1, share: 0.75, byReason: { "ssh-auth": 1 } });
  });

  it("reports an empty phase as null percentiles", () => {
    const line = JSON.stringify({
      schema: 1,
      startedAt: "2026-11-29T00:00:00.000Z",
      status: "error",
      durationMs: 0,
      phases: {},
    });
    const [day] = aggregateLandings([line]).days;
    expect(day?.phases.waitForTurn).toEqual(none);
    expect(day?.failedChecks.share).toBeNull();
  });
});

describe("failure classes", () => {
  const record = (extra: Record<string, unknown>) =>
    JSON.stringify({
      schema: 1,
      startedAt: "2026-11-29T10:00:00.000Z",
      stage: "before-wait",
      durationMs: 1000,
      phases: {},
      ...extra,
    });

  it("separates code failures from repeats of the same tree, infra failures and Windows failures", () => {
    const failed = [{ name: "lint", outcome: "FAIL" }];
    const text = [
      record({ status: "check-failed", tree: "t1", failedSteps: failed }),
      record({ status: "check-failed", tree: "t1", failedSteps: failed }),
      record({ status: "check-failed", tree: "t2", failedSteps: failed }),
      record({ status: "check-failed", tree: "t3" }),
      record({ status: "check-failed", tree: "t3", stage: "under-turn", failedSteps: failed }),
      record({ status: "windows-check-failed", windowsFailures: ["a.test.ts: boom"] }),
      record({ status: "windows-check-failed", stage: "under-turn" }),
      record({ status: "error", stage: "waiting" }),
      record({ status: "landed", stage: "under-turn", phases: { underTurnCheck: 5 } }),
    ].join("\n");
    const [day] = aggregateLandings([text]).days;
    expect(day!.failures).toEqual({
      "check-code": { beforeWait: 2, afterWait: 1 },
      "check-repeat": { beforeWait: 1, afterWait: 0 },
      "check-infra": { beforeWait: 1, afterWait: 0 },
      "windows-test": { beforeWait: 1, afterWait: 0 },
      "windows-infra": { beforeWait: 0, afterWait: 1 },
      conflict: { beforeWait: 0, afterWait: 0 },
      other: { beforeWait: 0, afterWait: 1 },
    });
  });

  it("rates the under-turn check apart from conflicts", () => {
    const text = [
      record({ status: "landed", stage: "under-turn", phases: { underTurnCheck: 5 } }),
      record({
        status: "check-failed",
        stage: "under-turn",
        mainMovedBeforeRequest: true,
        phases: { underTurnCheck: 5 },
        failedSteps: [{ name: "test", outcome: "FAIL" }],
      }),
      record({ status: "conflict", stage: "under-turn" }),
    ].join("\n");
    expect(aggregateLandings([text]).days[0]!.underTurnCheck).toEqual({
      ran: 2,
      mainMovedBeforeRequest: 1,
      failed: 1,
      rate: 0.5,
    });
  });
});

describe("time lost and wait phases", () => {
  const record = (extra: Record<string, unknown>) =>
    JSON.stringify({
      schema: 2,
      startedAt: "2026-12-01T10:00:00.000Z",
      stage: "before-wait",
      durationMs: 60_000,
      phases: {},
      ...extra,
    });

  it("counts the time of every attempt that did not land, by status and by the step it failed at", () => {
    const text = [
      record({ status: "landed", durationMs: 120_000 }),
      record({ status: "check-failed", failedStep: "lint" }),
      record({ status: "check-failed", failedStep: "lint" }),
      record({ status: "check-failed", failedStep: "install" }),
      record({ status: "conflict", failedStep: "rebase", durationMs: 240_000 }),
      record({ status: "lost-turn", failedStep: "push" }),
      record({ status: "error", failedStep: "/home/someone" }),
      record({ schema: 1, status: "windows-check-failed" }),
    ].join("\n");
    const [day] = aggregateLandings([text]).days;
    expect(day!.timeLost).toEqual({
      attempts: 7,
      minutes: 10,
      share: 0.833,
      byStatus: {
        "check-failed": { attempts: 3, minutes: 3 },
        conflict: { attempts: 1, minutes: 4 },
        error: { attempts: 1, minutes: 1 },
        "lost-turn": { attempts: 1, minutes: 1 },
        "windows-check-failed": { attempts: 1, minutes: 1 },
      },
      // An older record without a step, or with one outside the fixed set, is unattributed rather than guessed.
      byStep: {
        install: { attempts: 1, minutes: 1 },
        lint: { attempts: 2, minutes: 2 },
        push: { attempts: 1, minutes: 1 },
        rebase: { attempts: 1, minutes: 4 },
        unattributed: { attempts: 2, minutes: 2 },
      },
    });
  });

  it("reports the gate waits from records that measure a zero wait, and their share of landing time", () => {
    const text = [
      record({ status: "landed", phases: { localSlotWait: 0, checkSlotWait: 0, rebase: 1000 } }),
      record({ status: "landed", phases: { localSlotWait: 30_000, checkSlotWait: 0 } }),
      record({
        status: "check-failed",
        phases: { localSlotWait: 0, checkSlotWait: 6000, preWaitWindowsCheck: 9000 },
      }),
      // An older record wrote a gate wait only when there was one, so it would skew the percentiles.
      record({
        schema: 1,
        status: "landed",
        phases: { localSlotWait: 600_000, remoteProbe: 2000 },
      }),
    ].join("\n");
    const [day] = aggregateLandings([text]).days;
    expect({
      localSlotWait: day!.phases.localSlotWait,
      checkSlotWait: day!.phases.checkSlotWait,
      rebase: day!.phases.rebase,
      preWaitWindowsCheck: day!.phases.preWaitWindowsCheck,
      remoteProbe: day!.phases.remoteProbe,
      remoteLand: day!.phases.remoteLand,
      queueing: day!.queueing,
    }).toEqual({
      localSlotWait: { count: 3, p50Ms: 0, p90Ms: 30_000 },
      checkSlotWait: { count: 3, p50Ms: 0, p90Ms: 6000 },
      rebase: { count: 1, p50Ms: 1000, p90Ms: 1000 },
      preWaitWindowsCheck: { count: 1, p50Ms: 9000, p90Ms: 9000 },
      remoteProbe: { count: 1, p50Ms: 2000, p90Ms: 2000 },
      remoteLand: { count: 0, p50Ms: null, p90Ms: null },
      queueing: { minutes: 0.6, share: 0.2 },
    });
  });

  it("reports the share of installs skipped as unchanged and of test groups the check cache replayed", () => {
    const text = [
      record({
        status: "landed",
        installs: { ran: 1, skipped: 1 },
        testCache: { hits: 30, misses: 10 },
      }),
      record({
        status: "check-failed",
        installs: { ran: 0, skipped: 2 },
        testCache: { hits: 10, misses: 0 },
      }),
      // Untrusted counts are dropped; a record without them counts nothing.
      record({ status: "landed", installs: { ran: -1, skipped: "2" }, testCache: [1, 2] }),
      record({ status: "landed" }),
    ].join("\n");
    const [day] = aggregateLandings([text]).days;
    expect({ installs: day!.installs, testCache: day!.testCache }).toEqual({
      installs: { ran: 1, skipped: 3, skipRate: 0.75 },
      testCache: { hits: 40, misses: 10, hitRate: 0.8 },
    });
  });

  it("classifies a repeated check failure by time across merged files, whatever their order", () => {
    const failedLint = (startedAt: string) =>
      record({
        startedAt,
        status: "check-failed",
        tree: "t1",
        failedSteps: [{ name: "lint", outcome: "FAIL" }],
      });
    const later = failedLint("2026-12-02T10:00:00.000Z");
    const earlier = failedLint("2026-12-01T10:00:00.000Z");
    const failuresByDay = (texts: string[]) =>
      aggregateLandings(texts).days.map((day) => [
        day.date,
        day.failures["check-code"].beforeWait,
        day.failures["check-repeat"].beforeWait,
      ]);
    const expected = [
      ["2026-12-01", 1, 0],
      ["2026-12-02", 0, 1],
    ];
    expect(failuresByDay([later, earlier])).toEqual(expected);
    expect(failuresByDay([earlier, later])).toEqual(expected);
  });
});

describe("CPU-weighted turn checks", () => {
  const line = (
    day: number,
    underTurnCheck: number,
    scoped?: boolean,
    arm = scoped ? "on" : "off",
  ) =>
    JSON.stringify({
      schema: 1,
      startedAt: `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`,
      status: "landed",
      durationMs: underTurnCheck,
      phases: { underTurnCheck },
      ...(scoped === undefined ? {} : { checkLoads: { turn: { scoped, arm } } }),
    });

  it("splits the under-turn check by whether its scope was weighted", () => {
    const [day] = aggregateLandings([
      [
        line(1, 100_000, true),
        line(1, 300_000),
        line(1, 200_000, false),
        line(1, 999_000, false, "on"),
        line(1, 999_000, false, "ineligible"),
      ].join("\n"),
    ]).days;
    expect(day?.underTurnCheckByScope).toEqual({
      scoped: { count: 1, p50Ms: 100_000, p90Ms: 100_000 },
      unscoped: { count: 1, p50Ms: 200_000, p90Ms: 200_000 },
    });
  });

  it("flags a day whose under-turn p50 is over 1.3 times the earlier days' median", () => {
    const steady = [1, 2, 3].flatMap((day) => [
      line(day, 100_000),
      line(day, 100_000),
      line(day, 100_000),
    ]);
    const slow = [200_000, 200_000, 200_000].map((ms) => line(4, ms));
    const fine = [110_000, 110_000, 110_000].map((ms) => line(5, ms));
    expect(
      underTurnCheckRegressions(aggregateLandings([[...steady, ...slow, ...fine].join("\n")])),
    ).toEqual(["2026-12-04"]);
  });

  it("flags nothing before three earlier days exist", () => {
    const early = [1, 2].flatMap((day) => [100_000, 100_000, 100_000].map((ms) => line(day, ms)));
    const slow = [900_000, 900_000, 900_000].map((ms) => line(3, ms));
    expect(underTurnCheckRegressions(aggregateLandings([[...early, ...slow].join("\n")]))).toEqual(
      [],
    );
  });
});
