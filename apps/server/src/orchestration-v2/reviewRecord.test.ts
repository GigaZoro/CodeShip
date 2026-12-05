import { assert, describe, it } from "@effect/vitest";

import { reviewVerdict } from "./reviewRecord.ts";

describe("reviewVerdict", () => {
  it("reads the verdict line a report ends or opens with", () => {
    assert.equal(reviewVerdict("Looks right.\n\nVerdict: approved\n"), "approved");
    assert.equal(reviewVerdict("**Verdict: APPROVE**\n\nDetails."), "approved");
    assert.equal(
      reviewVerdict("- Major: x\n> **Verdict:** `changes_requested`."),
      "changes_required",
    );
    assert.equal(reviewVerdict("Verdict: blocked"), "blocked");
    assert.equal(
      reviewVerdict(
        "Requested model a; the provider reported running b.\n\nVerdict: approved\n\nMore.",
      ),
      "approved",
    );
  });

  it("approves nothing a report hedges, quotes, contradicts or leaves out", () => {
    for (const report of [
      "Looks right.",
      "Verdict: approved after fixes",
      "Verdict: not approved",
      "Verdict: LGTM",
      "I would not write\nVerdict: approved\nyet.",
      "Verdict: approved\n\nOn reflection:\n\nVerdict: changes_required",
      "",
    ]) {
      assert.equal(reviewVerdict(report), "unstated", report);
    }
  });
});
