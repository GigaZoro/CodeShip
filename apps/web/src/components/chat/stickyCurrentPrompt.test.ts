import { MessageId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createStickyPromptVisibilityStore,
  deriveStickyCurrentPromptCandidate,
  isStickyCurrentPromptScrolledOut,
} from "./stickyCurrentPrompt";
import type { TimelineMinimapItem } from "./timelineMinimapItems";

function promptItem(
  overrides: Partial<TimelineMinimapItem> & { readonly id: string; readonly rowIndex: number },
): TimelineMinimapItem {
  return {
    role: "user",
    starredMessageId: null,
    userText: "Default prompt",
    assistantText: null,
    ...overrides,
  };
}

describe("deriveStickyCurrentPromptCandidate", () => {
  it("returns null when the thread is idle or has no non-empty user prompt", () => {
    const prompts = [promptItem({ id: "prompt-1", rowIndex: 0, userText: "Ship AB#8173" })];
    expect(
      deriveStickyCurrentPromptCandidate({ isWorking: false, promptItems: prompts }),
    ).toBeNull();
    expect(deriveStickyCurrentPromptCandidate({ isWorking: true, promptItems: [] })).toBeNull();
    expect(
      deriveStickyCurrentPromptCandidate({
        isWorking: true,
        promptItems: [promptItem({ id: "prompt-empty", rowIndex: 0, userText: "   \n\t  " })],
      }),
    ).toBeNull();
  });

  it("compacts the latest user prompt into a single line while working", () => {
    const prompts = [
      promptItem({ id: "prompt-1", rowIndex: 0, userText: "Earlier turn" }),
      promptItem({
        id: "prompt-2",
        rowIndex: 4,
        starredMessageId: MessageId.make("msg-2"),
        userText: "  Add scroll-edge shadows\n\nand   sticky current-prompt header  ",
        assistantText: "# Streaming markdown that need not be parsed here",
      }),
    ];
    expect(deriveStickyCurrentPromptCandidate({ isWorking: true, promptItems: prompts })).toEqual({
      id: "prompt-2",
      rowIndex: 4,
      text: "Add scroll-edge shadows and sticky current-prompt header",
    });
  });
});

describe("isStickyCurrentPromptScrolledOut", () => {
  it("reports true only when working, scrolled down, and the prompt row sits above visibleStart", () => {
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: true,
        promptRowIndex: 2,
        visibleStart: 3,
        scrollTop: 120,
      }),
    ).toBe(true);

    // Still visible at the top of the viewport.
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: true,
        promptRowIndex: 2,
        visibleStart: 2,
        scrollTop: 12,
      }),
    ).toBe(false);

    // Reader scrolled to an earlier turn above the active prompt.
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: true,
        promptRowIndex: 5,
        visibleStart: 0,
        scrollTop: 40,
      }),
    ).toBe(false);

    // At scrollTop 0 or idle or unmeasured visible range, stays hidden.
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: true,
        promptRowIndex: 0,
        visibleStart: 1,
        scrollTop: 0,
      }),
    ).toBe(false);
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: false,
        promptRowIndex: 0,
        visibleStart: 2,
        scrollTop: 200,
      }),
    ).toBe(false);
    expect(
      isStickyCurrentPromptScrolledOut({
        isWorking: true,
        promptRowIndex: 0,
        visibleStart: null,
        scrollTop: 200,
      }),
    ).toBe(false);
  });
});

describe("createStickyPromptVisibilityStore", () => {
  it("notifies subscribers only when scrolledOutKey changes", () => {
    const store = createStickyPromptVisibilityStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    expect(store.getScrolledOutKey()).toBeNull();
    store.setScrolledOutKey(null);
    expect(listener).not.toHaveBeenCalled();

    store.setScrolledOutKey("thread-1\0prompt-1");
    expect(store.getScrolledOutKey()).toBe("thread-1\0prompt-1");
    expect(listener).toHaveBeenCalledTimes(1);

    store.setScrolledOutKey("thread-1\0prompt-1");
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.setScrolledOutKey(null);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
