import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";

interface CommitDraft {
  readonly message: string;
  /** Paths left out of the next commit. */
  readonly excludedFiles: ReadonlySet<string>;
}

interface Checkout {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
}

const EMPTY_DRAFT: CommitDraft = Object.freeze({ message: "", excludedFiles: new Set<string>() });

interface CommitDraftStore {
  readonly draftsByCheckout: Readonly<Record<string, CommitDraft>>;
  readonly update: (key: string, change: (draft: CommitDraft) => CommitDraft) => void;
}

const useCommitDraftStore = create<CommitDraftStore>((set) => ({
  draftsByCheckout: {},
  update: (key, change) =>
    set((state) => {
      const { [key]: current = EMPTY_DRAFT, ...others } = state.draftsByCheckout;
      const next = change(current);
      const isEmpty = next.message === "" && next.excludedFiles.size === 0;
      return { draftsByCheckout: isEmpty ? others : { ...others, [key]: next } };
    }),
}));

/**
 * A checkout's commit message and excluded files. They stay until a commit is made or the person
 * cancels, and outlive the controls that edit them: the details card and the command palette both
 * unmount theirs, and a commit that fails afterwards must not come back with the excluded files in it.
 */
export function useCommitDraft({ environmentId, cwd }: Checkout) {
  const key = `${environmentId ?? ""}\u0000${cwd ?? ""}`;
  const draft = useCommitDraftStore((state) => state.draftsByCheckout[key] ?? EMPTY_DRAFT);
  const update = useCommitDraftStore((state) => state.update);
  return {
    message: draft.message,
    setMessage: (message: string) => update(key, (current) => ({ ...current, message })),
    excludedFiles: draft.excludedFiles,
    setExcludedFiles: (excludedFiles: ReadonlySet<string>) =>
      update(key, (current) => ({ ...current, excludedFiles })),
    /** Drops the draft as this render saw it, so what is written during a commit stays. */
    clear: () =>
      update(key, (current) => ({
        message: current.message === draft.message ? "" : current.message,
        excludedFiles:
          current.excludedFiles === draft.excludedFiles
            ? EMPTY_DRAFT.excludedFiles
            : current.excludedFiles,
      })),
  };
}
