import { beforeEach, describe, expect, it } from "vite-plus/test";

import { browserTabs } from "../test/browserTabs";
import { useCommentDraftStore } from "./commentDraftStore";

/** The drafts a tab starts with when the browser already stores `state`. */
async function draftsRestoredFrom(state: unknown) {
  using tabs = browserTabs();
  tabs.localStorage.setItem("t3code:comment-drafts:v1", JSON.stringify({ state, version: 0 }));
  const tab = await tabs.open(() => import("./commentDraftStore"));
  return tab.useCommentDraftStore.getState().drafts;
}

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
    expect(
      await draftsRestoredFrom({ drafts: { "issue:7": "Same here", "issue:8": 3, "issue:9": "" } }),
    ).toEqual({ "issue:7": "Same here" });
  });

  it("starts empty when the saved value has no drafts", async () => {
    expect(await draftsRestoredFrom(null)).toEqual({});
  });
});
