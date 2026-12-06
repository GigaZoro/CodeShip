import { describe, expect, it } from "vite-plus/test";

import { aggregateLandings, underTurnCheckRegressions } from "./landingMetrics.ts";

const fixture = [
  '{"schema":1,"startedAt":"2026-11-27T23:50:00.000Z","branch":"t3/day-one-a","base":"aaaa111","head":"bbbb111","status":"landed","stage":"under-turn","releaseConfirmed":true,"durationMs":600000,"phases":{"rebase":2000,"preWaitCheck":300000,"waitForTurn":60000,"underTurnCheck":200000,"windowsCheck":180000,"push":8000,"leaseHold":230000}}',
  '{"schema":1,"startedAt":"2026-11-27T10:00:00.000Z","branch":"t3/day-one-b","base":"aaaa222","head":"bbbb222","status":"check-failed","stage":"before-wait","releaseConfirmed":null,"durationMs":300000,"phases":{"rebase":1000,"preWaitCheck":299000}}',
  "not json",
  '{"schema":2,"startedAt":"2026-11-27T11:00:00.000Z","status":"landed","durationMs":1,"phases":{}}',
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
          underTurnCheck: { ran: 1, failed: 0, rate: 0 },
          speculative: { ran: 0, reused: 0, rate: null },
          phases: {
            waitForTurn: { count: 1, p50Ms: 60000, p90Ms: 60000 },
            preWaitCheck: { count: 2, p50Ms: 299000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 200000, p90Ms: 200000 },
            windowsCheck: { count: 1, p50Ms: 180000, p90Ms: 180000 },
            leaseHold: { count: 1, p50Ms: 230000, p90Ms: 230000 },
          },
          underTurnCheckByScope: {
            scoped: none,
            unscoped: { count: 1, p50Ms: 200000, p90Ms: 200000 },
          },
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
          underTurnCheck: { ran: 1, failed: 0, rate: 0 },
          speculative: { ran: 2, reused: 1, rate: 0.5 },
          phases: {
            waitForTurn: { count: 3, p50Ms: 20000, p90Ms: 30000 },
            preWaitCheck: { count: 3, p50Ms: 200000, p90Ms: 300000 },
            underTurnCheck: { count: 1, p50Ms: 150000, p90Ms: 150000 },
            windowsCheck: { count: 1, p50Ms: 240000, p90Ms: 240000 },
            leaseHold: { count: 3, p50Ms: 160000, p90Ms: 250000 },
          },
          underTurnCheckByScope: {
            scoped: none,
            unscoped: { count: 1, p50Ms: 150000, p90Ms: 150000 },
          },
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
        phases: { underTurnCheck: 5 },
        failedSteps: [{ name: "test", outcome: "FAIL" }],
      }),
      record({ status: "conflict", stage: "under-turn" }),
    ].join("\n");
    expect(aggregateLandings([text]).days[0]!.underTurnCheck).toEqual({
      ran: 2,
      failed: 1,
      rate: 0.5,
    });
  });
});

describe("CPU-weighted turn checks", () => {
  const line = (day: number, underTurnCheck: number, scoped?: boolean) =>
    JSON.stringify({
      schema: 1,
      startedAt: `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`,
      status: "landed",
      durationMs: underTurnCheck,
      phases: { underTurnCheck },
      ...(scoped === undefined ? {} : { checkLoads: { turn: { scoped } } }),
    });

  it("splits the under-turn check by whether its scope was weighted", () => {
    const [day] = aggregateLandings([
      [line(1, 100_000, true), line(1, 300_000), line(1, 200_000, false)].join("\n"),
    ]).days;
    expect(day?.underTurnCheckByScope).toEqual({
      scoped: { count: 1, p50Ms: 100_000, p90Ms: 100_000 },
      unscoped: { count: 2, p50Ms: 200_000, p90Ms: 300_000 },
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
