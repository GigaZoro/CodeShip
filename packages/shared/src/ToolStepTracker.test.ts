import { assert, describe, it } from "@effect/vitest";

import { makeToolStepTracker } from "./ToolStepTracker.ts";

describe("ToolStepTracker", () => {
  it("puts calls issued while another is open in one step", () => {
    const tracker = makeToolStepTracker();
    const first = tracker.stepFor("a");
    assert.strictEqual(tracker.stepFor("b"), first);
    assert.strictEqual(tracker.stepFor("c"), first);
    assert.strictEqual(tracker.stepFor("a"), first);
  });

  it("starts a new step once every call has settled", () => {
    const tracker = makeToolStepTracker();
    const first = tracker.stepFor("a");
    tracker.stepFor("b");
    tracker.settle("a");
    assert.strictEqual(tracker.stepFor("c"), first);
    tracker.settle("b");
    tracker.settle("c");
    assert.notStrictEqual(tracker.stepFor("d"), first);
  });
});
