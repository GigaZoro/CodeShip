import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useThreadShellsForProjectRefs } from "~/state/entities";
import { resolvePreviousWorktreeSeed } from "../BranchToolbar.logic";

/**
 * Shared availability and execution for reusing a project's previous worktree so the composer
 * toolbar and command palette derive eligibility and apply the seed from the exact same state.
 */
export function usePreviousWorktreeAction(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId | null;
  readonly draftId?: DraftId;
  readonly worktreePath: string | null;
  readonly isServerThread: boolean;
  readonly envLocked: boolean;
  readonly forceNewWorktree: boolean;
  readonly offersWorkspaceModes: boolean;
  readonly onComposerFocusRequest?: () => void;
}) {
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const activeWorktreePath = input.forceNewWorktree ? null : input.worktreePath;
  const envModeLocked = input.envLocked || (input.isServerThread && activeWorktreePath !== null);
  const canPickWorkspace = input.offersWorkspaceModes && !envModeLocked && !input.forceNewWorktree;
  const eligible =
    canPickWorkspace &&
    !input.isServerThread &&
    input.environmentId !== null &&
    input.projectId !== null &&
    input.threadId !== null;
  const activeProjectRef =
    input.environmentId !== null && input.projectId !== null
      ? scopeProjectRef(input.environmentId, input.projectId)
      : null;
  const projectThreads = useThreadShellsForProjectRefs(
    eligible && activeProjectRef !== null ? [activeProjectRef] : [],
  );
  const previousWorktreeSeed = eligible
    ? resolvePreviousWorktreeSeed({
        threads: projectThreads,
        currentWorktreePath: activeWorktreePath,
      })
    : null;
  const canUsePreviousWorktree = eligible && previousWorktreeSeed !== null;

  const applyPreviousWorktree = (focusComposer = true) => {
    if (
      !canUsePreviousWorktree ||
      previousWorktreeSeed === null ||
      activeProjectRef === null ||
      input.environmentId === null ||
      input.threadId === null
    ) {
      return;
    }
    setDraftThreadContext(input.draftId ?? scopeThreadRef(input.environmentId, input.threadId), {
      branch: previousWorktreeSeed.branch,
      worktreePath: previousWorktreeSeed.worktreePath,
      envMode: "worktree",
      projectRef: activeProjectRef,
    });
    if (focusComposer) input.onComposerFocusRequest?.();
  };

  return {
    activeWorktreePath,
    envModeLocked,
    canPickWorkspace,
    previousWorktreeSeed,
    canUsePreviousWorktree,
    applyPreviousWorktree,
  };
}
