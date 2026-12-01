import { assert, describe, it } from "@effect/vitest";

import * as RepoCapTuning from "./RepoCapTuning.ts";

const MINUTE = 60_000;

const day = (
  date: string,
  waitForTurnP50Minutes: number | null,
  freeCheckSlots: number | null,
): RepoCapTuning.RepoCapDay => ({
  date,
  waitForTurnP50Ms: waitForTurnP50Minutes === null ? null : waitForTurnP50Minutes * MINUTE,
  freeCheckSlots,
});

describe("RepoCapTuning.stepRepoCap", () => {
  it("replays a week of records within 3-8, one step at most per day", () => {
    // Each completed day is offered several times, as a server that decides on every admission would.
    const week = [
      day("2026-11-20", 4, 3), // fast, room: 4 -> 5
      day("2026-11-21", 6, 2), // fast, room: 5 -> 6
      day("2026-11-22", 8, 1), // fast, no room: stays 6
      day("2026-11-23", 20, 5), // between thresholds: stays 6
      day("2026-11-24", 45, 4), // slow: 6 -> 5
      day("2026-11-25", 50, 0), // slow: 5 -> 4
      day("2026-11-26", 35, 6), // slow: 4 -> 3
    ];
    const caps: Array<number> = [];
    let state = RepoCapTuning.initialRepoCapState;
    for (const record of week) {
      const before = state.cap;
      for (let offered = 0; offered < 3; offered += 1) {
        state = RepoCapTuning.stepRepoCap(state, record, "2026-11-27");
      }
      assert.isAtMost(Math.abs(state.cap - before), 1);
      assert.isAtLeast(state.cap, RepoCapTuning.REPO_CAP_MIN);
      assert.isAtMost(state.cap, RepoCapTuning.REPO_CAP_MAX);
      caps.push(state.cap);
    }
    assert.deepStrictEqual(caps, [5, 6, 6, 6, 5, 4, 3]);
    assert.strictEqual(state.decidedDate, "2026-11-26");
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
    assert.deepStrictEqual(decided, { cap: 5, decidedDate: "2026-11-27" });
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
    // Having adopted the 23rd, it decides only the 24th itself: still one step a day.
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

describe("RepoCapTuning.fleetWaitForTurnP50Ms", () => {
  it("weights each machine's p50 by the attempts that waited", () => {
    assert.strictEqual(
      RepoCapTuning.fleetWaitForTurnP50Ms([
        { count: 1, p50Ms: 40 * MINUTE },
        { count: 9, p50Ms: 5 * MINUTE },
      ]),
      5 * MINUTE,
    );
    assert.strictEqual(
      RepoCapTuning.fleetWaitForTurnP50Ms([
        { count: 6, p50Ms: 40 * MINUTE },
        { count: 4, p50Ms: 5 * MINUTE },
      ]),
      40 * MINUTE,
    );
  });

  it("is null when no machine waited that day", () => {
    assert.isNull(RepoCapTuning.fleetWaitForTurnP50Ms([]));
    assert.isNull(RepoCapTuning.fleetWaitForTurnP50Ms([{ count: 0, p50Ms: null }]));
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
