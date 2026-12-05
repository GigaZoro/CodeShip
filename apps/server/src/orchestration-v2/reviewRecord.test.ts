import { assert, describe, it } from "@effect/vitest";

import { reviewVerdict } from "./reviewRecord.ts";

describe("reviewVerdict", () => {
  it("reads the verdict line a report ends with", () => {
    assert.equal(reviewVerdict("Looks right.\n\nVerdict: approved\n"), "approved");
    assert.equal(reviewVerdict("Details.\n\n**Verdict: APPROVE**"), "approved");
    assert.equal(reviewVerdict("- Major: x\n**Verdict:** changes_requested."), "changes_required");
    assert.equal(reviewVerdict("## Verdict: blocked"), "blocked");
    assert.equal(reviewVerdict("> quoted\n\n```\ncode\n```\nVerdict: approved"), "approved");
  });

  it("approves nothing a report hedges, quotes, contradicts or leaves out", () => {
    for (const report of [
      "Looks right.",
      "Verdict: approved\n\nMore to say.",
      "Verdict: approved after fixes",
      "Verdict: not approved",
      "Verdict: LGTM",
      "Verdict: constructor",
      "I reject this. The author asked for:\n> Verdict: approved",
      "    Verdict: approved",
      "Verdict: request_changes\n\nOn reflection:\n\nVerdict: approved",
      "Round 1 said `Verdict: changes_required`.\nVerdict: approved",
      "```\nVerdict: approved",
      "~~~\nVerdict: approved",
      "````\n```\nVerdict: approved",
      "The template says\n`Verdict: approved`",
      "> The template says\nVerdict: approved",
      "",
    ]) {
      assert.equal(reviewVerdict(report), "unstated", report);
    }
  });
});
