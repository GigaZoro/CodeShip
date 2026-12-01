import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_STATUS_MOMENT_MEMORY,
  nextStatusMoments,
  STATUS_MOMENT_COALESCE_MS,
  statusMomentAttribute,
  type StatusMomentSnapshot,
} from "./statusMoments";

const snap = (
  key: string,
  status: StatusMomentSnapshot["status"],
  completedAt: string | null = null,
  unseen = completedAt !== null,
): StatusMomentSnapshot => ({ key, status, completedAt, unseen });

function seeded(...snapshots: StatusMomentSnapshot[]) {
  return nextStatusMoments(EMPTY_STATUS_MOMENT_MEMORY, snapshots, 0).memory;
}

describe("nextStatusMoments", () => {
  it("only records a thread the first time it is seen", () => {
    const first = nextStatusMoments(
      EMPTY_STATUS_MOMENT_MEMORY,
      [snap("a", "input"), snap("b", "failed"), snap("c", "waiting", "t1")],
      0,
    );
    expect(first.moments).toEqual([]);
  });

  it.each([
    ["needsYou", "working", "approval"],
    ["needsYou", "working", "request"],
    ["failed", "working", "failed"],
    ["failed", "working", "limited"],
  ] as const)("emits %s when a thread goes from %s to %s", (kind, from, to) => {
    const next = nextStatusMoments(seeded(snap("a", from)), [snap("a", to)], 10);
    expect(next.moments).toEqual([{ key: "a", kind, seq: 1 }]);
  });

  it("emits done when a run completes and stays quiet while the state is unchanged", () => {
    const memory = seeded(snap("a", "working"));
    const done = nextStatusMoments(memory, [snap("a", "waiting", "t1")], 10);
    expect(done.moments).toEqual([{ key: "a", kind: "done", seq: 1 }]);
    expect(nextStatusMoments(done.memory, [snap("a", "waiting", "t1")], 5000).moments).toEqual([]);
  });

  it("does not repeat a needs-you moment for a thread that stays in that state", () => {
    const first = nextStatusMoments(seeded(snap("a", "working")), [snap("a", "input")], 10);
    expect(nextStatusMoments(first.memory, [snap("a", "input")], 9000).moments).toEqual([]);
  });

  it("folds five simultaneous completions into one moment", () => {
    const keys = ["a", "b", "c", "d", "e"];
    const memory = seeded(...keys.map((key) => snap(key, "working")));
    const next = nextStatusMoments(
      memory,
      keys.map((key) => snap(key, "waiting", "t1")),
      10,
    );
    expect(next.moments).toHaveLength(1);
  });

  it("folds a transition inside the window and plays one after it", () => {
    const first = nextStatusMoments(
      seeded(snap("a", "working"), snap("b", "working")),
      [snap("a", "waiting", "t1"), snap("b", "working")],
      100,
    );
    const inside = nextStatusMoments(
      first.memory,
      [snap("a", "waiting", "t1"), snap("b", "input")],
      100 + STATUS_MOMENT_COALESCE_MS - 1,
    );
    expect(inside.moments).toEqual([]);
    const outside = nextStatusMoments(
      first.memory,
      [snap("a", "waiting", "t1"), snap("b", "input")],
      100 + STATUS_MOMENT_COALESCE_MS,
    );
    expect(outside.moments).toEqual([{ key: "b", kind: "needsYou", seq: 2 }]);
  });
});

describe("nextStatusMoments canPlay", () => {
  it("skips a transition whose row cannot play and lets a later one open the burst", () => {
    const memory = seeded(snap("a", "working"), snap("b", "working"));
    const next = nextStatusMoments(
      memory,
      [snap("a", "input"), snap("b", "failed")],
      10,
      (key) => key === "b",
    );
    expect(next.moments).toEqual([{ key: "b", kind: "failed", seq: 1 }]);
  });

  it("ranks failed above an earlier done", () => {
    const memory = seeded(snap("a", "working"), snap("b", "working"));
    const next = nextStatusMoments(memory, [snap("a", "waiting", "t1"), snap("b", "failed")], 10);
    expect(next.moments[0]).toMatchObject({ key: "b", kind: "failed" });
  });

  it("plays nothing for a completion on a seen thread and opens no window", () => {
    const memory = seeded(snap("a", "working"), snap("b", "working"));
    const seen = nextStatusMoments(
      memory,
      [snap("a", "waiting", "t1", false), snap("b", "working")],
      10,
    );
    expect(seen.moments).toEqual([]);
    const later = nextStatusMoments(
      seen.memory,
      [snap("a", "waiting", "t1"), snap("b", "input")],
      20,
    );
    expect(later.moments).toEqual([{ key: "b", kind: "needsYou", seq: 1 }]);
  });

  it("opens no window when nothing is playable", () => {
    const memory = seeded(snap("a", "working"));
    const none = nextStatusMoments(memory, [snap("a", "input")], 10, () => false);
    expect(none.memory.lastEmittedAtMs).toBeNull();
  });
});

describe("statusMomentAttribute", () => {
  it("maps a moment onto the marker it settles into", () => {
    expect(statusMomentAttribute("done", "doneUnread")).toBe("done");
    expect(statusMomentAttribute("needsYou", "needsYou")).toBe("needsYou");
    expect(statusMomentAttribute("done", "pr")).toBeUndefined();
    expect(statusMomentAttribute(null, "failed")).toBeUndefined();
  });
});
