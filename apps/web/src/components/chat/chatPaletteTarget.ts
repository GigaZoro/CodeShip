import type { GitActionMenuItem } from "@t3tools/client-runtime/state/vcs";
import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ProjectScript,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";

/** Live active-thread workspace & composer actions published by ChatView for the command palette. */
export interface ChatPaletteTarget {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly openInCwd: string | null;
  readonly showOpenInPicker: boolean;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly canOperateTerminal: boolean;
  readonly runProjectScript: (script: ProjectScript) => void;
  readonly isGitRepo: boolean;
  readonly offersWorkspaceModes: boolean;
  readonly envLocked: boolean;
  readonly canChangeEnvironment: boolean;
  readonly openHostControl: () => void;
  readonly openWorkspaceControl: () => void;
  readonly openBranchPicker: () => void;
  readonly usePreviousWorktree: () => void;
}

/** Live Git actions published by the active thread's GitActionsControl for the command palette. */
export interface GitActionsPaletteTarget {
  readonly threadKey: string;
  readonly isRepo: boolean;
  readonly canWriteSourceControl: boolean;
  readonly isBusy: boolean;
  readonly menuItems: ReadonlyArray<GitActionMenuItem>;
  readonly canPublishRepository: boolean;
  readonly statusError: string | null;
  readonly runMenuItem: (item: GitActionMenuItem) => void;
  readonly openPublishDialog: () => void;
  readonly initializeGit: () => void;
}

const useChatPaletteTargetStore = create<{ readonly target: ChatPaletteTarget | null }>(() => ({
  target: null,
}));

export function useChatPaletteTarget(): ChatPaletteTarget | null {
  return useChatPaletteTargetStore((state) => state.target);
}

/** Offers a chat view's workspace and composer controls until the returned cleanup runs. */
export function publishChatPaletteTarget(target: ChatPaletteTarget): () => void {
  useChatPaletteTargetStore.setState({ target });
  return () => {
    if (useChatPaletteTargetStore.getState().target === target) {
      useChatPaletteTargetStore.setState({ target: null });
    }
  };
}

const useGitActionsPaletteTargetStore = create<{
  readonly target: GitActionsPaletteTarget | null;
}>(() => ({
  target: null,
}));

export function useGitActionsPaletteTarget(): GitActionsPaletteTarget | null {
  return useGitActionsPaletteTargetStore((state) => state.target);
}

/** Offers a thread's Git actions to the command palette until the returned cleanup runs. */
export function publishGitActionsPaletteTarget(target: GitActionsPaletteTarget): () => void {
  useGitActionsPaletteTargetStore.setState({ target });
  return () => {
    if (useGitActionsPaletteTargetStore.getState().target === target) {
      useGitActionsPaletteTargetStore.setState({ target: null });
    }
  };
}
