import { create } from "zustand";

import { shareBetweenTabs } from "./lib/tabSharedStorage";

interface CommentDraftStoreState {
  readonly drafts: Readonly<Record<string, string>>;
  readonly setDraft: (key: string, body: string) => void;
}

function restoreCommentDrafts(saved: unknown): Pick<CommentDraftStoreState, "drafts"> {
  const drafts = (saved as { drafts?: unknown }).drafts;
  return {
    drafts: Object.fromEntries(
      Object.entries(drafts ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
      ),
    ),
  };
}

/** Unsent comments on issues and pull requests, kept while other pages and tabs are open. */
export const useCommentDraftStore = create<CommentDraftStoreState>()(
  shareBetweenTabs(
    (set) => ({
      drafts: {},
      setDraft: (key, body) =>
        set((state) => {
          const { [key]: _previous, ...rest } = state.drafts;
          return { drafts: body.length > 0 ? { ...rest, [key]: body } : rest };
        }),
    }),
    {
      key: "t3code:comment-drafts:v1",
      version: 0,
      select: ({ drafts }) => ({ drafts }),
      restore: restoreCommentDrafts,
    },
  ),
);

export function useCommentDraft(key: string): readonly [string, (body: string) => void] {
  const body = useCommentDraftStore((state) => state.drafts[key] ?? "");
  const setDraft = useCommentDraftStore((state) => state.setDraft);
  return [body, (next) => setDraft(key, next)];
}
