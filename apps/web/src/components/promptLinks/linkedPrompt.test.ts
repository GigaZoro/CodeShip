import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { COMPOSER_DRAFT_STORAGE_KEY } from "~/composerDraftStore";
import { createMemoryStorage } from "~/lib/storage";

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("linked"));
const link = { text: "Review", hiddenCharacters: 0 };

/** Each call loads the app's modules again, as another tab on the same storage does. */
async function openTab() {
  vi.resetModules();
  const { useComposerDraftStore } = await import("~/composerDraftStore");
  const { placeLinkedPrompt } = await import("./linkedPrompt");
  return { drafts: useComposerDraftStore.getState, placeLinkedPrompt };
}

const saveDrafts = () => vi.advanceTimersByTimeAsync(300);

describe("a linked prompt and a draft another tab saved (AB#21212)", () => {
  let storage: ReturnType<typeof createMemoryStorage>;
  const savedDraft = () =>
    JSON.parse(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string).state.draftsByThreadKey[
      scopedThreadKey(threadRef)
    ];

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function twoTabsWithDraft(prompt: string) {
    const first = await openTab();
    first.drafts().setPrompt(threadRef, prompt);
    await saveDrafts();
    return { linkTab: await openTab(), otherTab: first };
  }

  it("goes below the text and settings the other tab saved since", async () => {
    const { linkTab, otherTab } = await twoTabsWithDraft("Plan");
    otherTab.drafts().setPrompt(threadRef, "Plan plus saved notes");
    otherTab.drafts().setRuntimeMode(threadRef, "approval-required");
    await saveDrafts();

    linkTab.placeLinkedPrompt(threadRef, link);
    linkTab.placeLinkedPrompt(threadRef, link);
    await saveDrafts();

    expect(savedDraft()).toMatchObject({
      prompt: "Plan plus saved notes\n\nReview",
      runtimeMode: "approval-required",
    });
  });

  it("adds nothing when the other tab already saved the same link", async () => {
    const { linkTab, otherTab } = await twoTabsWithDraft("Plan");
    otherTab.placeLinkedPrompt(threadRef, link);
    await saveDrafts();

    linkTab.placeLinkedPrompt(threadRef, link);
    await saveDrafts();

    expect(savedDraft().prompt).toBe("Plan\n\nReview");
  });

  it("does not bring back text the other tab sent", async () => {
    const { linkTab, otherTab } = await twoTabsWithDraft("Plan");
    otherTab.drafts().clearComposerContent(threadRef);
    await saveDrafts();

    linkTab.placeLinkedPrompt(threadRef, link);
    await saveDrafts();

    expect(savedDraft().prompt).toBe("Review");
  });

  it("keeps what this tab has not saved yet", async () => {
    const { linkTab, otherTab } = await twoTabsWithDraft("Plan");
    const image = {
      type: "image" as const,
      id: "unsaved",
      name: "unsaved.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUrl: "blob:unsaved",
      file: new File(["a"], "unsaved.png", { type: "image/png" }),
    };
    linkTab.drafts().addImage(threadRef, image);
    await saveDrafts();
    otherTab.drafts().setPrompt(threadRef, "Plan plus saved notes");
    await saveDrafts();

    linkTab.placeLinkedPrompt(threadRef, link);
    expect(linkTab.drafts().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Plan plus saved notes\n\nReview",
      images: [image],
    });

    linkTab.drafts().setPrompt(threadRef, "Typed here just now");
    linkTab.placeLinkedPrompt(threadRef, link);
    await saveDrafts();
    expect(savedDraft().prompt).toBe("Typed here just now\n\nReview");
  });
});
