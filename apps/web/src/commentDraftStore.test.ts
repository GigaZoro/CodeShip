import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useCommentDraftStore } from "./commentDraftStore";

const { persist } = useCommentDraftStore;
const saved = (drafts: unknown) => ({ state: { drafts } as never, version: 0 });

describe("commentDraftStore", () => {
  beforeEach(() => useCommentDraftStore.setState({ drafts: {} }));

  it("keeps one draft for each issue or pull request and forgets an emptied one", () => {
    const { setDraft } = useCommentDraftStore.getState();
    setDraft("issue:7", "Same here");
    setDraft("issue:8", "Other");
    setDraft("issue:7", "");
    expect(useCommentDraftStore.getState().drafts).toEqual({ "issue:8": "Other" });
  });

  it("restores saved drafts and drops entries that are not text", async () => {
    const { name, storage } = persist.getOptions();
    storage!.setItem(name!, saved({ "issue:7": "Same here", "issue:8": 3, "issue:9": "" }));
    await persist.rehydrate();
    expect(useCommentDraftStore.getState().drafts).toEqual({ "issue:7": "Same here" });
  });

  it("starts empty when the saved value has no drafts", async () => {
    const { name, storage } = persist.getOptions();
    storage!.setItem(name!, { state: null as never, version: 0 });
    await persist.rehydrate();
    expect(useCommentDraftStore.getState().drafts).toEqual({});
  });
});
