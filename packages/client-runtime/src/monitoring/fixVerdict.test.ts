import type { MonitoringFixOutcomeResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import { fixVerdict, requiredChatsForDrop, twoSidedFisherExactPValue } from "./fixVerdict.ts";
import { formatFixVerdict } from "./text.ts";

const DAY_MS = 86_400_000;

function makeOutcome(
  overrides: Partial<MonitoringFixOutcomeResult> = {},
): MonitoringFixOutcomeResult {
  return {
    status: "ready",
    code: "slow_command",
    fixMoment: "2026-11-12T00:00:00.000Z",
    multiEnvironment: false,
    baseline: {
      chats: 1_120,
      chatsHit: 112,
      days: 28,
      since: "2026-10-08T00:00:00.000Z",
      until: "2026-11-05T00:00:00.000Z",
    },
    baselineTooEarly: false,
    baselineHistoryDays: 28,
    after: {
      chats: 800,
      chatsHit: 24,
      days: 20,
      since: "2026-11-12T00:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
    },
    afterBuckets: [],
    integrity: { unanalyzed: 0, reopened: 0, deleted: 0 },
    analyzerVersionChanged: false,
    scopeFilters: {},
    ...overrides,
  };
}

/** Deterministic PRNG (Mulberry32) so the placebo calibration fixture is 100% reproducible. */
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("fixVerdict", () => {
  it("matches the 10%/40-a-day (~18 days) and 2%/10-a-day (too rare, ~386 days) power calibrations", () => {
    const chats10 = requiredChatsForDrop(0.1);
    const days10 = chats10 / 40;
    expect(chats10).toBeGreaterThanOrEqual(710);
    expect(chats10).toBeLessThanOrEqual(735);
    expect(days10).toBeGreaterThanOrEqual(17.5);
    expect(days10).toBeLessThanOrEqual(18.5);

    const chats2 = requiredChatsForDrop(0.02);
    const days2 = chats2 / 10;
    expect(days2).toBeGreaterThanOrEqual(380);
    expect(days2).toBeLessThanOrEqual(392);

    // 10% rate, 40 chats/day, only 5 days elapsed (200 chats) -> too_early with checkDueAt ~13 days later.
    const early = fixVerdict(
      makeOutcome({
        baseline: {
          chats: 1_120,
          chatsHit: 112,
          days: 28,
          since: "2026-10-08T00:00:00.000Z",
          until: "2026-11-05T00:00:00.000Z",
        },
        after: {
          chats: 200,
          chatsHit: 14,
          days: 5,
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-11-17T00:00:00.000Z",
        },
      }),
      { nowMs: Date.parse("2026-11-17T00:00:00.000Z") },
    );
    expect(early?.kind).toBe("too_early");
    if (early?.kind === "too_early") {
      expect(early.daysNeeded).toBeGreaterThanOrEqual(17.5);
      expect(early.daysNeeded).toBeLessThanOrEqual(18.5);
      expect(early.checkDueAt).not.toBeNull();
    }

    // 2% rate, 10 chats/day -> too_rare (> 90 days needed).
    const rare = fixVerdict(
      makeOutcome({
        baseline: {
          chats: 280,
          chatsHit: 6,
          days: 28,
          since: "2026-10-08T00:00:00.000Z",
          until: "2026-11-05T00:00:00.000Z",
        },
        after: {
          chats: 100,
          chatsHit: 1,
          days: 10,
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-11-22T00:00:00.000Z",
        },
      }),
    );
    expect(rare?.kind).toBe("too_rare");
  });

  it("placebo calibration: placing 50 fake fix dates at peaks of unfixed weak points yields Lower for fewer than 5%", () => {
    const rng = mulberry32(20261201);
    const rates = [0.08, 0.1, 0.12, 0.15, 0.2];
    let lowerCount = 0;
    const totalPlacebos = 50;

    for (let trial = 0; trial < totalPlacebos; trial += 1) {
      const rate = rates[trial % rates.length]!;
      const chatsPerDay = 40;
      const totalDays = 100;
      const dailyHits: number[] = [];
      for (let day = 0; day < totalDays; day += 1) {
        let hits = 0;
        for (let chat = 0; chat < chatsPerDay; chat += 1) {
          if (rng() < rate) hits += 1;
        }
        dailyHits.push(hits);
      }

      // Find the worst 7-day peak window in days [28..65] (where a user would click "Fix root cause")
      // with NO real fix applied.
      let peakStart = 28;
      let peakSum = -1;
      for (let start = 28; start <= 65; start += 1) {
        let sum = 0;
        for (let d = 0; d < 7; d += 1) sum += dailyHits[start + d]!;
        if (sum > peakSum) {
          peakSum = sum;
          peakStart = start;
        }
      }

      // Excluded 28-day baseline strictly before the peak window: [peakStart - 28, peakStart).
      let baselineHits = 0;
      for (let d = peakStart - 28; d < peakStart; d += 1) baselineHits += dailyHits[d]!;
      const baselineChats = 28 * chatsPerDay;

      // Post-"fix" 28-day window strictly after the peak window: [peakStart + 7, peakStart + 35).
      let afterHits = 0;
      const afterBuckets = [];
      for (let w = 0; w < 4; w += 1) {
        let wHits = 0;
        for (let d = 0; d < 7; d += 1) wHits += dailyHits[peakStart + 7 + w * 7 + d]!;
        afterHits += wHits;
        afterBuckets.push({
          since: DateTime.formatIso(
            DateTime.makeUnsafe(
              Date.parse("2026-09-01T00:00:00.000Z") + (peakStart + 7 + w * 7) * DAY_MS,
            ),
          ),
          until: DateTime.formatIso(
            DateTime.makeUnsafe(
              Date.parse("2026-09-01T00:00:00.000Z") + (peakStart + 14 + w * 7) * DAY_MS,
            ),
          ),
          chats: 7 * chatsPerDay,
          chatsHit: wHits,
        });
      }
      const afterChats = 28 * chatsPerDay;

      const verdict = fixVerdict(
        makeOutcome({
          baseline: {
            chats: baselineChats,
            chatsHit: baselineHits,
            days: 28,
            since: "2026-10-01T00:00:00.000Z",
            until: "2026-10-29T00:00:00.000Z",
          },
          after: {
            chats: afterChats,
            chatsHit: afterHits,
            days: 28,
            since: "2026-11-05T00:00:00.000Z",
            until: "2026-12-03T00:00:00.000Z",
          },
          afterBuckets,
        }),
      );
      if (verdict?.kind === "lower") lowerCount += 1;
    }

    expect(lowerCount / totalPlacebos).toBeLessThan(0.05);
  });

  it("produces every honest verdict state and never uses the words 'fixed' or 'because'", () => {
    // Not measurable (usage_limit).
    const notMeasurable = fixVerdict(makeOutcome({ code: "usage_limit" }))!;
    expect(notMeasurable.kind).toBe("not_measurable");

    // Held for unanalyzed chats.
    const held = fixVerdict(
      makeOutcome({
        status: "held_unanalyzed",
        integrity: { unanalyzed: 3, reopened: 0, deleted: 0 },
      }),
    )!;
    expect(held.kind).toBe("held_unanalyzed");

    // Rule of three: 0 hits in 80 chats when baseline was 10% (3/80 = 0.0375 < 0.05 = baselineRate/2).
    const notSeen = fixVerdict(
      makeOutcome({
        after: {
          chats: 80,
          chatsHit: 0,
          days: 2,
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-11-14T00:00:00.000Z",
        },
      }),
    )!;
    expect(notSeen.kind).toBe("not_seen");

    // Lower: 24 of 800 vs 112 of 1120 (80 baseline-equivalent events >= 45, exact p << 0.05).
    const lower = fixVerdict(makeOutcome({ analyzerVersionChanged: true }))!;
    expect(lower.kind).toBe("lower");
    expect(twoSidedFisherExactPValue(112, 1120, 24, 800)).toBeLessThan(0.0001);

    // No change: reached powered sample (800 >= 721) at same ~10% rate.
    const noChange = fixVerdict(
      makeOutcome({
        after: {
          chats: 800,
          chatsHit: 78,
          days: 20,
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-12-02T00:00:00.000Z",
        },
      }),
    )!;
    expect(noChange.kind).toBe("no_change");

    // Back: higher again over two consecutive post-fix windows.
    const back = fixVerdict(
      makeOutcome({
        after: {
          chats: 400,
          chatsHit: 64,
          days: 14,
          since: "2026-11-12T00:00:00.000Z",
          until: "2026-11-26T00:00:00.000Z",
        },
        afterBuckets: [
          {
            since: "2026-11-12T00:00:00.000Z",
            until: "2026-11-19T00:00:00.000Z",
            chats: 200,
            chatsHit: 30,
          },
          {
            since: "2026-11-19T00:00:00.000Z",
            until: "2026-11-26T00:00:00.000Z",
            chats: 200,
            chatsHit: 34,
          },
        ],
      }),
    )!;
    expect(back.kind).toBe("back");

    for (const verdict of [notMeasurable, held, notSeen, lower, noChange, back]) {
      const formatted = formatFixVerdict(verdict, "2026-11-12T00:00:00.000Z");
      expect(formatted).not.toBeNull();
      const combined = `${formatted!.label} ${formatted!.analyzerNote ?? ""}`.toLowerCase();
      expect(combined).not.toContain("fixed");
      expect(combined).not.toContain("because");
    }
    expect(formatFixVerdict(lower, "2026-11-12T00:00:00.000Z")?.analyzerNote).toBe(
      "Monitoring counts differently since this fix.",
    );
    expect(formatFixVerdict(back, "2026-11-12T00:00:00.000Z")?.showFixAgain).toBe(true);
  });
});
