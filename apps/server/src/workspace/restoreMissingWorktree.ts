import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { gitOutputLine, normalizeLegacyWorktreeList } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { gitObjectIdPattern } from "./WorktreeOwnershipStore.ts";
import {
  isWorkspaceBranchCheckedOut,
  isWorkspaceGitTimeout,
  isWorkspaceMissingDiagnostic,
  MANAGED_WORKTREE_LOCK_REASON,
  WorkspaceMissingDiagnostic,
  WorktreeRecreateError,
  WorktreeRecreateNoBaseError,
  type WorktreeRecoveryError,
  type WorktreeThread,
} from "./WorkspaceGuardService.ts";
import { canonicalize } from "./workspaceLease.ts";

// The recovery engine behind WorkspaceGuard. Only WorkspaceGuard.ts imports it; the
// architecture test in WorkspaceGuard.test.ts keeps every entry point behind the guard.

// Bounds how many set-aside copies of one worktree can pile up next to it.
const MAX_RESCUE_FOLDERS = 3;
const isWorktreeRecreateNoBaseError = Schema.is(WorktreeRecreateNoBaseError);

export const makeWorktreeRecovery = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const taskFolders = yield* TaskFolders.TaskFolders;

  const runGit = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit: boolean) =>
    git.execute({
      operation: "WorkspaceGuard.git",
      cwd,
      args,
      allowNonZeroExit,
      env: { LANGUAGE: "C" },
      timeoutMs: 15_000,
    });
  const readGit = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = true) =>
    runGit(cwd, args, allowNonZeroExit).pipe(
      Effect.retry({ times: 1, while: (error) => error.reason === "timed_out" }),
    );
  const gitOrFail = (cwd: string, args: ReadonlyArray<string>) => runGit(cwd, args, false);
  // A missing worktree under a symlinked parent still matches Git's resolved entry.
  const canonical = (target: string) =>
    canonicalize(fileSystem, path, path.resolve(target)).pipe(
      Effect.map((resolved) => (path.sep === "\\" ? resolved.toLowerCase() : resolved)),
    );

  const probeGit = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit: boolean) =>
    readGit(cwd, args, allowNonZeroExit).pipe(
      Effect.catchIf(isWorkspaceGitTimeout, Effect.fail, (cause) =>
        Effect.logDebug("could not inspect Git workspace layout", { cause }).pipe(Effect.as(null)),
      ),
    );
  const readLayout = (cwd: string, args: ReadonlyArray<string>) =>
    probeGit(cwd, args, false).pipe(
      Effect.map((result) => (result === null ? null : gitOutputLine(result.stdout))),
    );
  const commonDirOf = (cwd: string) =>
    readLayout(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  /**
   * Live means all three: `<path>/.git` itself exists (no walk-up into a parent repository),
   * Git names `path` as its top level, and the checkout shares the project's common Git dir.
   */
  const inspectWorktree = Effect.fn("WorkspaceGuard.inspectWorktree")(function* (
    worktreePath: string,
    expectedRepoRoot: string,
  ) {
    if (
      !(yield* fileSystem
        .exists(path.join(worktreePath, ".git"))
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return null;
    const result = yield* probeGit(
      worktreePath,
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "HEAD",
        "--symbolic-full-name",
        "HEAD",
      ],
      true,
    );
    if (result === null) return null;
    // An unborn HEAD fails the HEAD lookups; the layout lines still decide liveness.
    const layout =
      result.exitCode === 0
        ? gitOutputLine(result.stdout)
        : yield* readLayout(worktreePath, [
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
          ]);
    if (layout === null) return null;
    const lines = layout.split(/\r?\n/);
    const symbolic = result.exitCode === 0 && lines.length >= 4 ? lines.pop() : undefined;
    const headLine = result.exitCode === 0 && lines.length >= 3 ? lines.pop() : undefined;
    // rev-parse has no NUL mode. Ask separately only when a path spans multiple lines.
    const [topLevel, commonDir] =
      lines.length > 2
        ? [
            yield* readLayout(worktreePath, [
              "rev-parse",
              "--path-format=absolute",
              "--show-toplevel",
            ]),
            yield* commonDirOf(worktreePath),
          ]
        : lines;
    if (!topLevel || !commonDir) return null;
    if ((yield* canonical(topLevel)) !== (yield* canonical(worktreePath))) return null;
    const expectedCommonDir = yield* commonDirOf(expectedRepoRoot);
    if (
      expectedCommonDir === null ||
      (yield* canonical(commonDir)) !== (yield* canonical(expectedCommonDir))
    )
      return null;
    const headSha = headLine && gitObjectIdPattern.test(headLine) ? headLine : null;
    return {
      headSha,
      headState: symbolic?.startsWith("refs/heads/") ? ("branch" as const) : ("detached" as const),
    };
  });

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("WorkspaceGuard.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", { threadId: thread.id });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  // Files left in a folder without its checkout are never deleted: the whole folder moves to a
  // bounded sibling, or recovery fails closed (Windows refuses to rename a process's cwd).
  const setAsideZombie = Effect.fn("WorkspaceGuard.setAsideZombie")(function* (
    worktreePath: string,
    branch: string | null,
  ) {
    const failClosed = new WorkspaceMissingDiagnostic({
      reason: "corrupted_zombie_nonempty",
      worktreePath,
      branch,
    });
    const parent = path.dirname(worktreePath);
    const base = path.basename(worktreePath);
    for (let slot = 1; slot <= MAX_RESCUE_FOLDERS; slot++) {
      const rescue = path.join(parent, `.${base}.codeship-rescue-${slot}`);
      if (yield* fileSystem.exists(rescue).pipe(Effect.orElseSucceed(() => true))) continue;
      yield* fileSystem.rename(worktreePath, rescue).pipe(Effect.mapError(() => failClosed));
      yield* Effect.logWarning("moved a worktree folder without its checkout aside", {
        slot,
      });
      return rescue;
    }
    return yield* failClosed;
  });

  // A failed recreation leaves at most an empty folder; the files go back where they were.
  const putBackZombie = Effect.fn("WorkspaceGuard.putBackZombie")(
    function* (worktreePath: string, rescue: string) {
      if (yield* fileSystem.exists(worktreePath)) {
        if ((yield* fileSystem.readDirectory(worktreePath)).length > 0) return;
        yield* fileSystem.remove(worktreePath);
      }
      yield* fileSystem.rename(rescue, worktreePath);
    },
    Effect.catch((cause) =>
      Effect.logWarning("left a worktree folder set aside after a failed recovery", { cause }),
    ),
  );

  const inspectRegisteredWorktrees = Effect.fn("WorkspaceGuard.inspectRegisteredWorktrees")(
    function* (cwd: string, worktreePath: string, branch: string | null) {
      const args = ["worktree", "list", "--porcelain"];
      const withNul = yield* readGit(cwd, [...args, "-z"]);
      // Git before 2.36 rejects -z with a usage error.
      const legacy = withNul.exitCode === 129 ? yield* readGit(cwd, args) : null;
      if ((legacy ?? withNul).exitCode !== 0)
        return { lock: null, branchCheckedOutElsewhere: false };
      const records = legacy === null ? withNul.stdout : normalizeLegacyWorktreeList(legacy.stdout);
      let lock: { readonly entry: string; readonly reason: string } | null = null;
      let branchCheckedOutElsewhere = false;
      const target = yield* canonical(worktreePath);
      for (const block of records.split("\0\0")) {
        const [name, ...fields] = block.split("\0");
        if (!name?.startsWith("worktree ")) continue;
        const locked = fields.find((field) => field === "locked" || field.startsWith("locked "));
        const holdsBranch = branch !== null && fields.includes(`branch refs/heads/${branch}`);
        if (!holdsBranch && locked === undefined) continue;
        const entry = name.slice("worktree ".length);
        if ((yield* canonical(entry)) !== target) {
          if (holdsBranch) branchCheckedOutElsewhere = true;
        } else if (locked !== undefined) {
          lock = { entry, reason: locked.slice("locked".length).trim() };
        }
      }
      return { lock, branchCheckedOutElsewhere };
    },
  );

  const commitOf = (cwd: string, revision: string) =>
    readGit(cwd, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).pipe(
      Effect.map((result) => {
        const sha = result.stdout.trim();
        return result.exitCode === 0 && gitObjectIdPattern.test(sha) ? sha : null;
      }),
    );
  const isAncestor = (cwd: string, ancestor: string, descendant: string) =>
    readGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
      Effect.map((result) => result.exitCode === 0),
    );

  const resolveRecreateBase = Effect.fn("WorkspaceGuard.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitWorkflow.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitWorkflow.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      if (yield* gitWorkflow.hasCommit({ cwd, refName })) {
        return { refName, baseRefName: refName };
      }
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* gitWorkflow.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* gitWorkflow.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* gitWorkflow.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  // Attached: the local branch wins; otherwise the strict descendant of the last known head and
  // the pushed branch. Detached: exactly the last known commit. Checkpoint refs are never used:
  // they snapshot untracked files, which may hold secrets a fresh checkout should not revive.
  const recreateCheckout = Effect.fn("WorkspaceGuard.recreateCheckout")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly branch: string | null;
    readonly lastKnownHeadSha: string | null;
    readonly detached: boolean;
    /** False when the caller reads the index right away (a rollback restoring files). */
    readonly refreshIndexInBackground: boolean;
  }) {
    const { cwd, worktreePath, branch } = input;
    const createOptions = { refreshIndexInBackground: input.refreshIndexInBackground };
    const lastKnown =
      input.lastKnownHeadSha === null ? null : yield* commitOf(cwd, input.lastKnownHeadSha);
    const primaryRemoteName = yield* gitWorkflow.resolvePrimaryRemoteName(cwd).pipe(
      Effect.catchIf(
        (error) => error.reason !== "timed_out",
        () => Effect.succeed(null),
      ),
    );
    if (branch === null || input.detached) {
      if (lastKnown !== null) {
        yield* gitWorkflow.createWorktree(
          { cwd, refName: lastKnown, path: worktreePath },
          createOptions,
        );
        return;
      }
      if (input.detached && input.lastKnownHeadSha !== null) {
        return yield* new WorkspaceMissingDiagnostic({
          reason: "detached_head_missing",
          worktreePath,
          branch,
          expectedSha: input.lastKnownHeadSha,
        });
      }
      const base = yield* resolveRecreateBase(cwd, primaryRemoteName);
      if (base === null) return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
      // Detached checkout avoids colliding with the project's checked-out branch.
      const { commitSha } = yield* gitWorkflow.resolveCommit({ cwd, revision: base.refName });
      yield* gitWorkflow.createWorktree(
        { cwd, refName: commitSha, path: worktreePath },
        createOptions,
      );
      return;
    }
    const localBranchNames = yield* gitWorkflow.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitWorkflow.createWorktree(
        { cwd, refName: branch, path: worktreePath },
        createOptions,
      );
      return;
    }
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef =
      primaryRemoteName === null ? null : `refs/remotes/${primaryRemoteName}/${branch}`;
    const pushed = pushedRef === null ? null : yield* commitOf(cwd, pushedRef);
    let start: string | null = null;
    if (pushed !== null && lastKnown !== null && pushed !== lastKnown) {
      if (yield* isAncestor(cwd, lastKnown, pushed)) start = pushedRef;
      else if (yield* isAncestor(cwd, pushed, lastKnown)) start = lastKnown;
      else
        return yield* new WorkspaceMissingDiagnostic({
          reason: "diverged",
          worktreePath,
          branch,
          expectedSha: lastKnown,
          foundSha: pushed,
        });
    } else if (pushed !== null) {
      start = pushedRef;
    } else if (lastKnown !== null) {
      start = lastKnown;
    }
    if (start !== null) {
      yield* gitWorkflow.createWorktree(
        {
          cwd,
          refName: start,
          newRefName: branch,
          path: worktreePath,
        },
        createOptions,
      );
      return;
    }
    const base = yield* resolveRecreateBase(cwd, primaryRemoteName);
    if (base === null) return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    yield* gitWorkflow.createWorktree(
      {
        cwd,
        refName: base.refName,
        newRefName: branch,
        ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
        path: worktreePath,
      },
      createOptions,
    );
  });

  /** Recreates one managed checkout that is not live, keeping its native lock. */
  const recoverCheckout = Effect.fn("WorkspaceGuard.recoverCheckout")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly branch: string | null;
    readonly lastKnownHeadSha: string | null;
    readonly detached: boolean;
    /** False when the caller reads the index right away (a rollback restoring files). */
    readonly refreshIndexInBackground: boolean;
  }) {
    const { cwd, worktreePath, branch } = input;
    const exists = yield* fileSystem.exists(worktreePath);
    if (exists && (yield* fileSystem.exists(path.join(worktreePath, ".git")))) {
      return yield* new WorkspaceMissingDiagnostic({
        reason: "foreign_checkout",
        worktreePath,
        branch,
      });
    }
    // A leaf symlink would move and recreate a folder outside the managed root.
    if (
      yield* fileSystem.readLink(worktreePath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
    ) {
      return yield* new WorkspaceMissingDiagnostic({
        reason: "external_worktree",
        worktreePath,
        branch,
      });
    }
    const { lock, branchCheckedOutElsewhere } = yield* inspectRegisteredWorktrees(
      cwd,
      worktreePath,
      input.detached ? null : branch,
    );
    if (lock !== null && lock.reason !== MANAGED_WORKTREE_LOCK_REASON) {
      return yield* new WorkspaceMissingDiagnostic({
        reason: "human_locked",
        worktreePath,
        branch,
      });
    }
    if (branchCheckedOutElsewhere) {
      return yield* new WorkspaceMissingDiagnostic({
        reason: "branch_in_use",
        worktreePath,
        branch,
      });
    }
    // `git worktree add` accepts an empty target folder.
    const rescue =
      exists && (yield* fileSystem.readDirectory(worktreePath)).length > 0
        ? yield* setAsideZombie(worktreePath, branch)
        : undefined;
    yield* Effect.gen(function* () {
      const unregister = gitWorkflow.pruneWorktrees({ cwd, path: worktreePath });
      if (lock === null) yield* unregister;
      else
        yield* Effect.acquireUseRelease(
          gitOrFail(cwd, ["worktree", "unlock", lock.entry]),
          () => unregister,
          (_, exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : gitOrFail(cwd, ["worktree", "lock", "--reason", lock.reason, lock.entry]).pipe(
                  Effect.ignoreCause({ log: true }),
                ),
        );
      yield* recreateCheckout(input);
      if (lock === null) return;
      yield* gitOrFail(cwd, [
        "worktree",
        "lock",
        "--reason",
        MANAGED_WORKTREE_LOCK_REASON,
        worktreePath,
      ]);
    }).pipe(
      Effect.onError(() =>
        rescue === undefined ? Effect.void : putBackZombie(worktreePath, rescue),
      ),
    );
    return yield* commitOf(worktreePath, "HEAD").pipe(
      Effect.tap((headSha) =>
        headSha === null
          ? Effect.logWarning("could not find HEAD after recovering a workspace", { worktreePath })
          : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("could not record HEAD after recovering a workspace", { cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
  });

  const mapRecreateError =
    (worktreePath: string, branch: string | null) =>
    (cause: unknown): WorktreeRecoveryError => {
      if (isWorkspaceGitTimeout(cause) || isWorkspaceMissingDiagnostic(cause)) return cause;
      if (isWorktreeRecreateNoBaseError(cause)) return cause;
      if (isWorkspaceBranchCheckedOut(cause)) {
        return new WorkspaceMissingDiagnostic({ reason: "branch_in_use", worktreePath, branch });
      }
      return new WorktreeRecreateError({ worktreePath, branch, cause });
    };

  // A task folder can miss one repository's worktree while the thread's own folder is there.
  const restoreTaskFolder = Effect.fn("WorkspaceGuard.restoreTaskFolder")(function* (
    thread: WorktreeThread,
    taskFolder: TaskFolder,
    branch: string,
    refreshIndexInBackground: boolean,
  ) {
    yield* taskFolders
      .restore({
        taskFolder,
        branch,
        projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
        recreate: (checkout) =>
          Effect.logWarning("recreating missing worktree", { threadId: thread.id }).pipe(
            Effect.andThen(
              recoverCheckout({
                cwd: checkout.repositoryPath,
                worktreePath: checkout.worktreePath,
                branch,
                lastKnownHeadSha: null,
                detached: false,
                refreshIndexInBackground,
              }),
            ),
          ),
      })
      .pipe(Effect.mapError(mapRecreateError(thread.worktreePath ?? "", branch)));
  });

  const worktreeAdminLocked = Effect.fn("WorkspaceGuard.worktreeAdminLocked")(function* (
    cwd: string,
    worktreePath: string,
  ) {
    const commonDir = yield* commonDirOf(cwd);
    if (commonDir === null) return false;
    const worktreesDir = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem
      .readDirectory(worktreesDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    if (entries.length === 0) return false;
    const target = yield* canonical(worktreePath);
    for (const entry of entries) {
      const adminDir = path.join(worktreesDir, entry);
      const rawGitdir = yield* fileSystem
        .readFileString(path.join(adminDir, "gitdir"))
        .pipe(Effect.orElseSucceed(() => null));
      if (rawGitdir === null) continue;
      const entryPath = path.dirname(path.resolve(adminDir, rawGitdir.trim()));
      if ((yield* canonical(entryPath)) !== target) continue;
      return yield* fileSystem
        .exists(path.join(adminDir, "locked"))
        .pipe(Effect.orElseSucceed(() => false));
    }
    return false;
  });

  return {
    inspectWorktree,
    recoveryEvidence: Effect.fn("WorkspaceGuard.recoveryEvidence")(
      function* (cwd: string, worktreePath: string, branch: string | null) {
        const lock = yield* worktreeAdminLocked(cwd, worktreePath);
        const tip = branch === null ? null : yield* commitOf(cwd, "refs/heads/" + branch);
        return (lock ? "locked" : "open") + ":" + (tip ?? "missing");
      },
      Effect.orElseSucceed(() => "unknown"),
    ),
    recoverCheckout: (input: Parameters<typeof recoverCheckout>[0]) =>
      recoverCheckout(input).pipe(
        Effect.mapError(mapRecreateError(input.worktreePath, input.branch)),
      ),
    recreateScratchFolder,
    restoreTaskFolder,
    findTaskFolder: (worktreePath: string) =>
      taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null)),
    isManagedWorktreePath,
    findProject: (projectId: ProjectId) =>
      projects.getById(projectId).pipe(Effect.map(Option.getOrUndefined)),
  };
});
