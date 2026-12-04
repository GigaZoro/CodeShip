import { assert, describe, it } from "@effect/vitest";

import { countWaitForTurn } from "@t3tools/shared/landingMetrics";

import * as RepoCapTuning from "./RepoCapTuning.ts";

const MINUTE = 60_000;

const day = (
  date: string,
  waitForTurnP50Minutes: number | null,
  freeCheckSlots: number | null,
): RepoCapTuning.RepoCapDay => ({
  date,
  waitForTurn: countWaitForTurn(
    waitForTurnP50Minutes === null ? [] : [waitForTurnP50Minutes * MINUTE],
  ),
  freeCheckSlots,
});

describe("RepoCapTuning.stepRepoCap", () => {
  it("replays a week of records with one decision per day and a cap within 3-8", () => {
    // Each completed day is offered several times, as a server that decides on every admission would.
    const week = [
      day("2026-11-20", 1, 4), // idle: 4 -> 6
      day("2026-11-21", 6, 2), // fast, room: 6 -> 7
      day("2026-11-22", 8, 1), // fast, no room: stays 7
      day("2026-11-23", 20, 5), // between thresholds: stays 7
      day("2026-11-24", 61, 4), // backed up: 7 -> 5
      day("2026-11-25", 50, 0), // slow: 5 -> 4
      day("2026-11-26", 35, 6), // slow: 4 -> 3
    ];
    const caps: Array<number> = [];
    let state = RepoCapTuning.initialRepoCapState;
    for (const record of week) {
      for (let offered = 0; offered < 3; offered += 1) {
        state = RepoCapTuning.stepRepoCap(state, record, "2026-11-27");
      }
      assert.isAtLeast(state.cap, RepoCapTuning.REPO_CAP_MIN);
      assert.isAtMost(state.cap, RepoCapTuning.REPO_CAP_MAX);
      caps.push(state.cap);
    }
    assert.deepStrictEqual(caps, [6, 7, 7, 7, 5, 4, 3]);
    assert.strictEqual(state.decidedDate, "2026-11-26");
  });

  it.each([
    {
      name: "raises by two when landing is idle and four check slots are free",
      cap: 4,
      wait: 1.99,
      slots: 4,
      expected: 6,
    },
    { name: "raises by one at a two-minute wait", cap: 4, wait: 2, slots: 4, expected: 5 },
    { name: "raises by one with two free check slots", cap: 4, wait: 1, slots: 2, expected: 5 },
    { name: "raises by one with three free check slots", cap: 4, wait: 1, slots: 3, expected: 5 },
    { name: "lowers by one between 30 and 60 minutes", cap: 6, wait: 45, slots: 4, expected: 5 },
    { name: "lowers by one at a 60-minute wait", cap: 6, wait: 60, slots: 4, expected: 5 },
    {
      name: "lowers by two above 60 minutes without a check-slot sample",
      cap: 6,
      wait: 61,
      slots: null,
      expected: 4,
    },
    { name: "clamps a two-slot raise to eight", cap: 7, wait: 1, slots: 4, expected: 8 },
    { name: "clamps a two-slot reduction to three", cap: 4, wait: 61, slots: null, expected: 3 },
  ])("$name", ({ cap, wait, slots, expected }) => {
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(
        { cap, decidedDate: null },
        day("2026-11-26", wait, slots),
        "2026-11-27",
      ).cap,
      expected,
    );
  });

  it("stays within the bounds over a long run of fast or slow days", () => {
    let fast = RepoCapTuning.initialRepoCapState;
    let slow = RepoCapTuning.initialRepoCapState;
    for (let index = 1; index <= 14; index += 1) {
      const date = `2026-11-${String(index).padStart(2, "0")}`;
      fast = RepoCapTuning.stepRepoCap(fast, day(date, 1, 10), "2026-11-29");
      slow = RepoCapTuning.stepRepoCap(slow, day(date, 90, 10), "2026-11-29");
    }
    assert.strictEqual(fast.cap, RepoCapTuning.REPO_CAP_MAX);
    assert.strictEqual(slow.cap, RepoCapTuning.REPO_CAP_MIN);
  });

  it("decides a day only after it ends, and never an earlier day again", () => {
    const today = RepoCapTuning.stepRepoCap(
      RepoCapTuning.initialRepoCapState,
      day("2026-11-27", 1, 5),
      "2026-11-27",
    );
    assert.deepStrictEqual(today, RepoCapTuning.initialRepoCapState);

    const decided = RepoCapTuning.stepRepoCap(today, day("2026-11-27", 1, 5), "2026-11-28");
    assert.deepStrictEqual(decided, { cap: 6, decidedDate: "2026-11-27" });
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(decided, day("2026-11-27", 61, 0), "2026-11-28"),
      decided,
    );
    // A late record for an earlier day, e.g. from a peer that was offline, does not step again.
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(decided, day("2026-11-26", 1, 5), "2026-11-28"),
      decided,
    );
  });

  it("holds the cap on a day without landings or without a check-slot sample", () => {
    const state = { cap: 5, decidedDate: "2026-11-25" };
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", null, 5), "2026-11-28"),
      { cap: 5, decidedDate: "2026-11-26" },
    );
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", 1, null), "2026-11-28"),
      { cap: 5, decidedDate: "2026-11-26" },
    );
    // A slow day lowers the cap whether or not slots were sampled.
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", 31, null), "2026-11-28"),
      { cap: 4, decidedDate: "2026-11-26" },
    );
  });

  it("treats the thresholds as strict", () => {
    const state = RepoCapTuning.initialRepoCapState;
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", 10, 2), "2026-11-28").cap,
      4,
    );
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", 30, 2), "2026-11-28").cap,
      4,
    );
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(state, day("2026-11-26", 9.99, 2), "2026-11-28").cap,
      5,
    );
  });

  it("brings a stored cap outside 3-8 back inside it", () => {
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(
        { cap: 12, decidedDate: null },
        day("2026-11-26", 1, 9),
        "2026-11-28",
      ).cap,
      RepoCapTuning.REPO_CAP_MAX,
    );
    assert.strictEqual(
      RepoCapTuning.stepRepoCap(
        { cap: 1, decidedDate: null },
        day("2026-11-26", 20, 9),
        "2026-11-28",
      ).cap,
      RepoCapTuning.REPO_CAP_MIN,
    );
  });
});

describe("RepoCapTuning.adoptFleetDecision", () => {
  it("catches up to the newest decision a linked machine made", () => {
    // The laptop sat out three slow days at 8 while the VPS stepped down to 5.
    const laptop = { cap: 8, decidedDate: "2026-11-20" };
    const adopted = RepoCapTuning.adoptFleetDecision(laptop, [
      { cap: 6, decidedDate: "2026-11-22" },
      { cap: 5, decidedDate: "2026-11-23" },
    ]);
    assert.deepStrictEqual(adopted, { cap: 5, decidedDate: "2026-11-23" });
    // The adopted decision prevents tuning the 23rd again.
    assert.deepStrictEqual(
      RepoCapTuning.stepRepoCap(adopted, day("2026-11-23", 50, 0), "2026-11-25"),
      adopted,
    );
  });

  it("keeps its own newer decision, and takes the lower cap for the same day", () => {
    const own = { cap: 6, decidedDate: "2026-11-23" };
    assert.deepStrictEqual(
      RepoCapTuning.adoptFleetDecision(own, [{ cap: 3, decidedDate: "2026-11-22" }]),
      own,
    );
    assert.deepStrictEqual(
      RepoCapTuning.adoptFleetDecision(own, [{ cap: 7, decidedDate: "2026-11-23" }]),
      own,
    );
    assert.deepStrictEqual(
      RepoCapTuning.adoptFleetDecision(own, [{ cap: 5, decidedDate: "2026-11-23" }]),
      { cap: 5, decidedDate: "2026-11-23" },
    );
    assert.deepStrictEqual(
      RepoCapTuning.adoptFleetDecision(RepoCapTuning.initialRepoCapState, [
        { cap: 7, decidedDate: "2026-11-23" },
      ]),
      { cap: 7, decidedDate: "2026-11-23" },
    );
  });
});

describe("RepoCapTuning.poolWaitForTurn", () => {
  const hostA = countWaitForTurn([1, 1, 100].map((minutes) => minutes * MINUTE));
  const hostB = countWaitForTurn([100, 100].map((minutes) => minutes * MINUTE));

  it("pools to the median of all waits, where each host's own median would say 1 minute", () => {
    // A's p50 is 1 minute and B's 100; a count-weighted median of those would pick 1. The pooled p50 is 100.
    const pooled = RepoCapTuning.poolWaitForTurn([hostA, hostB]);
    assert.deepStrictEqual(pooled, {
      count: 5,
      below2Min: 2,
      below10Min: 2,
      atMost30Min: 2,
      atMost60Min: 2,
    });
    assert.isFalse(pooled.below10Min >= Math.ceil(pooled.count / 2));
    const state = RepoCapTuning.stepRepoCap(
      { cap: 6, decidedDate: null },
      { date: "2026-11-26", waitForTurn: pooled, freeCheckSlots: 6 },
      "2026-11-27",
    );
    assert.strictEqual(state.cap, 4);
  });

  it("changes only who is covered when a host is offline", () => {
    assert.deepStrictEqual(RepoCapTuning.poolWaitForTurn([hostB]), countWaitForTurn([6e6, 6e6]));
  });

  it("is empty when no machine waited that day", () => {
    assert.strictEqual(RepoCapTuning.poolWaitForTurn([]).count, 0);
  });
});

describe("RepoCapTuning.parseRepoCapOverride", () => {
  it("accepts a strict positive integer and ignores anything else", () => {
    assert.strictEqual(RepoCapTuning.parseRepoCapOverride(undefined), null);
    assert.strictEqual(RepoCapTuning.parseRepoCapOverride("2"), 2);
    assert.strictEqual(RepoCapTuning.parseRepoCapOverride(" 6 "), 6);
    for (const raw of ["0", "-1", "2.5", "abc", ""]) {
      assert.strictEqual(RepoCapTuning.parseRepoCapOverride(raw), null);
    }
  });
});
