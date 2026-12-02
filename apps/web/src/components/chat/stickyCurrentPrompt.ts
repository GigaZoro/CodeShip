import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import { resolveTimelineMinimapPreview, type TimelineMinimapItem } from "./timelineMinimapItems";

const MAX_STICKY_PROMPT_RAW_LENGTH = 600;

export interface StickyCurrentPromptCandidate {
  readonly id: string;
  readonly rowIndex: number;
  readonly text: string;
}

export function deriveStickyCurrentPromptCandidate(input: {
  readonly isWorking: boolean;
  readonly promptItems: ReadonlyArray<TimelineMinimapItem>;
  readonly fallbackText?: string;
}): StickyCurrentPromptCandidate | null {
  if (!input.isWorking || input.promptItems.length === 0) {
    return null;
  }
  const latestPrompt = input.promptItems.at(-1);
  if (!latestPrompt) {
    return null;
  }
  const trimmedUserText = latestPrompt.userText?.trimStart() ?? null;
  const boundedUserText =
    trimmedUserText && trimmedUserText.length > 0
      ? trimmedUserText.slice(
          0,
          splitsSurrogatePair(trimmedUserText, MAX_STICKY_PROMPT_RAW_LENGTH)
            ? MAX_STICKY_PROMPT_RAW_LENGTH - 1
            : MAX_STICKY_PROMPT_RAW_LENGTH,
        )
      : null;
  const preview =
    boundedUserText !== null
      ? resolveTimelineMinimapPreview({
          ...latestPrompt,
          userText: boundedUserText,
          // Omit assistant markdown so streaming chunks never trigger markdown parsing here.
          assistantText: null,
        })
      : null;
  const text =
    boundedUserText === null
      ? (input.fallbackText ?? "Attachment").trim()
      : preview?.userText || boundedUserText.replace(/\s+/g, " ").trim();
  if (!text) {
    return null;
  }
  return {
    id: latestPrompt.id,
    rowIndex: latestPrompt.rowIndex,
    text,
  };
}

export function isStickyCurrentPromptScrolledOut(input: {
  readonly isWorking: boolean;
  readonly promptRowIndex: number | null;
  readonly visibleStart: number | null | undefined;
  readonly scrollTop: number;
}): boolean {
  return Boolean(
    input.isWorking &&
    input.promptRowIndex !== null &&
    input.visibleStart != null &&
    input.scrollTop > 0 &&
    input.visibleStart > input.promptRowIndex,
  );
}

export interface StickyPromptVisibilityStore {
  readonly getScrolledOutKey: () => string | null;
  readonly setScrolledOutKey: (nextKey: string | null) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createStickyPromptVisibilityStore(): StickyPromptVisibilityStore {
  let scrolledOutKey: string | null = null;
  const listeners = new Set<() => void>();
  return {
    getScrolledOutKey: () => scrolledOutKey,
    setScrolledOutKey: (nextKey) => {
      if (scrolledOutKey === nextKey) {
        return;
      }
      scrolledOutKey = nextKey;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
