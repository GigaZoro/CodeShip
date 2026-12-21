import type { GitActionMenuItem } from "@t3tools/client-runtime/state/vcs";
import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ProjectScript,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";

import type { PaletteGitRepositoryDescriptor } from "./threadGitTargets";

export const PRIMARY_GIT_TARGET_KEY = "__primary__";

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
  readonly canPickBranch: boolean;
  readonly canPickWorkspace: boolean;
  readonly canUsePreviousWorktree: boolean;
  readonly offersWorkspaceModes: boolean;
  readonly envLocked: boolean;
  readonly canChangeEnvironment: boolean;
  readonly openHostControl: () => void;
  readonly openWorkspaceControl: () => void;
  readonly openBranchPicker: () => void;
  readonly usePreviousWorktree: () => void;
}

/** Live Git actions published by a single GitActionsControl (primary folder or tracked repo). */
export interface GitActionsPaletteTarget {
  readonly threadKey: string;
  readonly targetKey: string;
  readonly name: string;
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

/** Git target catalog published by ThreadDetailsPanel using the same eligibility rules as the panel. */
export interface GitActionsPaletteCatalog {
  readonly threadKey: string;
  readonly canPickBranch: boolean;
  readonly offersPrimaryGit: boolean;
  readonly primaryName: string;
  readonly repositories: ReadonlyArray<PaletteGitRepositoryDescriptor>;
  readonly emptyReason: string | null;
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

interface KeepAlivePaletteGitTarget {
  readonly threadKey: string;
  readonly targetKey: string;
}

interface GitActionsPaletteState {
  readonly catalog: GitActionsPaletteCatalog | null;
  readonly targetsByKey: ReadonlyMap<string, GitActionsPaletteTarget>;
  readonly requestedRepoKey: string | null;
  readonly keepAliveTarget: KeepAlivePaletteGitTarget | null;
}

const EMPTY_TARGETS_MAP: ReadonlyMap<string, GitActionsPaletteTarget> = new Map();

const useGitActionsPaletteStore = create<GitActionsPaletteState>(() => ({
  catalog: null,
  targetsByKey: EMPTY_TARGETS_MAP,
  requestedRepoKey: null,
  keepAliveTarget: null,
}));

export function useGitActionsPaletteCatalog(): GitActionsPaletteCatalog | null {
  return useGitActionsPaletteStore((state) => state.catalog);
}

export function useGitActionsPaletteTargets(): ReadonlyMap<string, GitActionsPaletteTarget> {
  return useGitActionsPaletteStore((state) => state.targetsByKey);
}

export function useRequestedPaletteGitRepository(): string | null {
  return useGitActionsPaletteStore((state) => state.requestedRepoKey);
}

export function useKeepAlivePaletteGitTarget(): KeepAlivePaletteGitTarget | null {
  return useGitActionsPaletteStore((state) => state.keepAliveTarget);
}

export function setRequestedPaletteGitRepository(key: string | null): void {
  if (useGitActionsPaletteStore.getState().requestedRepoKey === key) return;
  useGitActionsPaletteStore.setState({ requestedRepoKey: key });
}

export function keepPaletteGitTargetAlive(target: KeepAlivePaletteGitTarget | null): void {
  const current = useGitActionsPaletteStore.getState().keepAliveTarget;
  if (
    current === target ||
    (current !== null &&
      target !== null &&
      current.threadKey === target.threadKey &&
      current.targetKey === target.targetKey)
  ) {
    return;
  }
  useGitActionsPaletteStore.setState({ keepAliveTarget: target });
}

export function clearPaletteGitTargetKeepAlive(threadKey: string): void {
  if (useGitActionsPaletteStore.getState().keepAliveTarget?.threadKey !== threadKey) return;
  useGitActionsPaletteStore.setState({ keepAliveTarget: null });
}

/**
 * Offers a thread's Git target catalog (primary + tracked repos) until cleanup runs.
 * Preserves `requestedRepoKey` (owned by CommandPalette) and `keepAliveTarget` (released on
 * thread switch/unmount) across same-thread catalog refreshes.
 */
export function publishGitActionsPaletteCatalog(catalog: GitActionsPaletteCatalog): () => void {
  useGitActionsPaletteStore.setState({ catalog });
  return () => {
    if (useGitActionsPaletteStore.getState().catalog === catalog) {
      useGitActionsPaletteStore.setState({ catalog: null });
    }
  };
}

/** Offers one mounted GitActionsControl's live actions until the returned cleanup runs. */
export function publishGitActionsPaletteTarget(target: GitActionsPaletteTarget): () => void {
  useGitActionsPaletteStore.setState((state) => {
    const next = new Map(state.targetsByKey);
    next.set(target.targetKey, target);
    return { targetsByKey: next };
  });
  return () => {
    useGitActionsPaletteStore.setState((state) => {
      if (state.targetsByKey.get(target.targetKey) !== target) return state;
      const next = new Map(state.targetsByKey);
      next.delete(target.targetKey);
      return { targetsByKey: next };
    });
  };
}
