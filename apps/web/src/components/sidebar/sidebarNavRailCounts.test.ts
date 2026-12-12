import { describe, expect, it } from "vite-plus/test";

import { countNeedsYouReasons, manualStepsBadge, railNeedsYou } from "./sidebarNavRailCounts";

describe("sidebar rail counts", () => {
  it("countNeedsYouReasons tallies each reason", () => {
    expect(
      countNeedsYouReasons([
        "failed",
        "failed",
        "limited",
        "approval",
        "input",
        "request",
        "stalled",
      ]),
    ).toEqual({ approval: 1, input: 1, request: 1, failed: 2, limited: 1, stalled: 1 });
  });

  it.each([
    { view: null, expected: { kind: "none" } },
    { view: { status: "loading" }, expected: { kind: "none" } },
    { view: { status: "listed", groups: [], count: 0 }, expected: { kind: "none" } },
    {
      view: {
        status: "listed",
        groups: [],
        classes: [],
        readFailures: [{ reason: "token-rejected" }],
        count: 1,
      },
      expected: { kind: "count", count: 1, moneyDecisions: 0 },
    },
    {
      view: {
        status: "listed",
        count: 5,
        groups: [
          { machine: "Mac", steps: [{ kind: "needs-you" }, { kind: "hands-on" }] },
          { machine: "PC", steps: [{ kind: "hands-on" }] },
        ],
        // A class is one item to do, so a money class is one decision however many steps it holds.
        classes: [
          { kind: "needs-you", steps: [{ kind: "needs-you" }, { kind: "needs-you" }] },
          { kind: "hands-on", steps: [{ kind: "hands-on" }, { kind: "hands-on" }] },
        ],
      },
      expected: { kind: "count", count: 5, moneyDecisions: 2 },
    },
  ])("manualStepsBadge $expected.kind", ({ view, expected }) => {
    expect(manualStepsBadge(view as never)).toEqual(expected);
  });

  it("railNeedsYou adds money decisions from manual steps to the threads that need you", () => {
    const breakdown = {
      approval: 1,
      input: 0,
      request: 0,
      failed: 2,
      limited: 0,
      stalled: 0,
    };
    expect(railNeedsYou(breakdown, { kind: "count", count: 4, moneyDecisions: 1 })).toEqual({
      count: 4,
      breakdown,
      moneyDecisions: 1,
    });
    expect(railNeedsYou(breakdown, { kind: "none" }).count).toBe(3);
  });
});
