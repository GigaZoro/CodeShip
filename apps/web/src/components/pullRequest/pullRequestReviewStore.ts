import { type PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { shareBetweenTabs } from "../../lib/tabSharedStorage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & { readonly id: string };

// Content-derived ids can collide across comments, and a counter restarts below persisted ids.
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

export function pullRequestReviewKey(reference: PullRequestRef): string {
  return JSON.stringify([
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly editComment: (key: string, commentId: string, body: string) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, comments: ReadonlyArray<PendingReviewComment>) => void;
  readonly clear: (key: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const isCommentDraft = Schema.is(PullRequestReviewCommentDraft);
const isPendingComment = (entry: unknown): entry is PendingReviewComment =>
  isCommentDraft(entry) && typeof (entry as { id?: unknown }).id === "string";

type PersistedReviewDrafts = Pick<PullRequestReviewStoreState, "drafts" | "summaries">;

function restoreReviewDrafts(saved: unknown): PersistedReviewDrafts {
  const candidate = saved as Partial<Record<keyof PersistedReviewDrafts, unknown>>;
  const drafts: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  for (const [key, comments] of Object.entries(candidate.drafts ?? {})) {
    const valid = Array.isArray(comments) ? comments.filter(isPendingComment) : [];
    if (valid.length > 0) drafts[key] = valid;
  }
  const summaries: Record<string, string> = {};
  for (const [key, body] of Object.entries(candidate.summaries ?? {})) {
    if (typeof body === "string") summaries[key] = body;
  }
  return { drafts, summaries };
}

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()(
  shareBetweenTabs(
    (set) => ({
      drafts: {},
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      editComment: (key, commentId, body) =>
        set((state) => {
          const comments = state.drafts[key] ?? EMPTY;
          if (!comments.some((entry) => entry.id === commentId && entry.body !== body))
            return state;
          return {
            drafts: {
              ...state.drafts,
              [key]: comments.map((entry) => (entry.id === commentId ? { ...entry, body } : entry)),
            },
          };
        }),
      removeComment: (key, commentId) =>
        set((state) => {
          const remaining = (state.drafts[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      removeComments: (key, comments) =>
        set((state) => {
          // A comment edited during submission no longer equals the submitted one and stays pending.
          const remaining = (state.drafts[key] ?? EMPTY).filter(
            (entry) => !comments.some((submitted) => Equal.equals(submitted, entry)),
          );
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      clear: (key) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      setSummary: (key, body) =>
        set((state) => ({ summaries: { ...state.summaries, [key]: body } })),
      clearSummary: (key, submittedBody) =>
        set((state) => {
          // Keep summary edits made during submission; the textarea stays editable.
          if (state.summaries[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
    }),
    {
      key: "t3code:pull-request-review-drafts:v1",
      version: 0,
      select: ({ drafts, summaries }) => ({ drafts, summaries }),
      restore: restoreReviewDrafts,
    },
  ),
);

export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}
