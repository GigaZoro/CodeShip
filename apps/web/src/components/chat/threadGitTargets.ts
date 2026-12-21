import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  threadRepositorySections,
  type PinnedThreadRepository,
  type ThreadRepositoryScope,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { ProjectTrackedFolder, TaskFolder } from "@t3tools/contracts";

export interface ThreadGitTargetEligibility {
  readonly tracksFolders: boolean;
  readonly folderIsRepo: boolean;
  readonly offersGit: boolean;
  readonly offersPrimaryGit: boolean;
  readonly reachesTracked: boolean;
}

export interface PaletteGitRepositoryDescriptor {
  readonly key: string;
  readonly name: string;
  readonly cwd: string;
}

/**
 * Shared Git target rules for both `ThreadDetailsPanel` and the command palette so a plain folder
 * tracking separate repositories never offers Git initialization on the container folder.
 */
export function resolveThreadGitTargetEligibility(input: {
  readonly gitCwd: string | null;
  readonly isGitRepo: boolean;
  readonly worktreePath: string | null;
  readonly project: {
    readonly workspaceRoot: string;
    readonly isScratch?: true;
    readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  } | null;
  readonly serverConfig:
    | { readonly scratchWorkspaceRoot?: string | null | undefined }
    | null
    | undefined;
  readonly taskFolder: Pick<TaskFolder, "projectIsWorktree"> | null;
  readonly hasProjectName: boolean;
}): ThreadGitTargetEligibility {
  const tracksFolders = (input.project?.trackedFolders?.length ?? 0) > 0;
  // A task folder's plain project directory can sit inside someone else's repository.
  const folderIsRepo = input.isGitRepo && input.taskFolder?.projectIsWorktree !== false;
  // A No project thread's folder sits inside the shared scratch root, so it must never get git.
  // Until the config and project load, a No project thread looks like any other folder.
  const offersGit =
    input.gitCwd !== null &&
    input.serverConfig != null &&
    input.project !== null &&
    !isScratchProject(input.project, input.serverConfig.scratchWorkspaceRoot);
  // A plain folder that tracks repositories is not asked to become one itself.
  const offersPrimaryGit =
    offersGit &&
    input.hasProjectName &&
    (folderIsRepo || (!tracksFolders && input.taskFolder === null));
  const reachesTracked = input.worktreePath === null ? tracksFolders : input.taskFolder !== null;
  return { tracksFolders, folderIsRepo, offersGit, offersPrimaryGit, reachesTracked };
}

/**
 * Resolves the tracked repositories the command palette exposes under Git actions for a thread:
 * task-folder worktrees, changed/pinned repositories, and (when no task folder scopes the thread)
 * the project's tracked folders.
 */
export function resolveThreadPaletteRepositories(input: {
  readonly changed: ReadonlyArray<ThreadRepositoryScope>;
  readonly pinned: ReadonlyArray<PinnedThreadRepository>;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly threadCwd: string | null;
  readonly taskFolder: Pick<TaskFolder, "repositories" | "root"> | null;
  readonly reachesTracked: boolean;
}): ReadonlyArray<PaletteGitRepositoryDescriptor> {
  const sections = threadRepositorySections({
    changed: input.changed,
    pinned: input.pinned,
    threadCwd: input.threadCwd,
    showAll: true,
    taskFolder: input.taskFolder,
    reachesTracked: input.reachesTracked,
  });
  const result: PaletteGitRepositoryDescriptor[] = sections.visible.map((section) => ({
    key: section.key,
    name: section.name,
    cwd: section.cwd,
  }));
  if (input.taskFolder === null && input.reachesTracked && input.trackedFolders) {
    const seen = new Set<string>([
      ...(input.threadCwd === null ? [] : [input.threadCwd]),
      ...result.map((entry) => entry.key),
    ]);
    for (const folder of input.trackedFolders) {
      if (seen.has(folder.path)) continue;
      seen.add(folder.path);
      result.push({ key: folder.path, name: folder.name, cwd: folder.path });
    }
  }
  return result;
}
