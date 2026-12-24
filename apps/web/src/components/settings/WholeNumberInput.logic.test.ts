import { describe, expect, it } from "vite-plus/test";
import {
  cancelWholeNumberField,
  commitWholeNumberField,
  editWholeNumberField,
  failWholeNumberField,
  syncWholeNumberField,
  wholeNumberField,
  type WholeNumberField,
} from "./WholeNumberInput.logic";

describe("whole number field", () => {
  const type = (field: WholeNumberField, ...drafts: string[]) =>
    drafts.reduce(editWholeNumberField, field);

  const commit = (field: WholeNumberField) => commitWholeNumberField(field, { min: 1, max: 90 });

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(wholeNumberField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commit(typed);
    expect(committed.submit).toBe(30);
    expect(commit(committed.field).submit).toBeNull();

    const confirmed = syncWholeNumberField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["", "0", "91", "1.5", "abc"])("restores the saved value for %j", (draft) => {
    const committed = commit(type(wholeNumberField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });

  it("a rejected save falls back to the saved value and can be retried", () => {
    const submitted = commit(type(wholeNumberField(14), "30")).field;
    expect(failWholeNumberField(submitted, submitted.revision).draft).toBe("14");

    const rejectedWhileCleared = failWholeNumberField(type(submitted, ""), submitted.revision);
    expect(rejectedWhileCleared.draft).toBe("");
    expect(commit(rejectedWhileCleared).field.draft).toBe("14");
    expect(commit(type(rejectedWhileCleared, "30")).submit).toBe(30);
  });

  it("retyping a value that saved on only some environments sends it again", () => {
    const submitted = commit(type(wholeNumberField(14), "30")).field;
    const partlySaved = failWholeNumberField(
      syncWholeNumberField(submitted, 30),
      submitted.revision,
    );
    expect(commit(partlySaved).submit).toBeNull();
    expect(commit(type(partlySaved, "3", "30")).submit).toBe(30);
  });

  it("returning to the saved value while another save is in flight saves it again", () => {
    const submitted = commit(type(wholeNumberField(14), "30")).field;
    const back = commit(type(submitted, "14"));
    expect(back.submit).toBe(14);
    expect(failWholeNumberField(back.field, submitted.revision)).toBe(back.field);

    const settled = syncWholeNumberField(back.field, 14);
    expect(settled.pending).toBeNull();
    expect(syncWholeNumberField(settled, 14)).toBe(settled);
    expect(syncWholeNumberField(settled, 20).draft).toBe("20");
  });

  it("keeps a later save in flight when an earlier one is confirmed", () => {
    const first = commit(type(wholeNumberField(14), "30")).field;
    const second = commit(type(first, "60")).field;
    const firstConfirmed = syncWholeNumberField(second, 30);
    expect(firstConfirmed).toMatchObject({ saved: 30, draft: "60", pending: 60 });
    expect(failWholeNumberField(firstConfirmed, second.revision)).toMatchObject({
      draft: "30",
      pending: null,
    });
  });

  it("a cancelled edit restores the saved value and saves nothing", () => {
    const cancelled = cancelWholeNumberField(type(wholeNumberField(14), "1"));
    expect(cancelled).toMatchObject({ draft: "14", dirty: false });
    expect(commit(cancelled).submit).toBeNull();
  });

  it("keeps a draft in progress when the saved value changes underneath it", () => {
    const typing = type(wholeNumberField(14), "4");
    expect(syncWholeNumberField(typing, 30)).toMatchObject({ saved: 30, draft: "4" });
  });
});
