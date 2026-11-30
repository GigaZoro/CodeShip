import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

/**
 * Where `worktreePath` stands among the worktrees of the repository at `workspaceRoot`: "listed"
 * is a worktree whose directory is there, "unlisted" is not one (removed, pruned, or another
 * folder), and "unknown" means the root lists no worktrees, as a Scratch folder that is no
 * repository does not.
 */
export const projectWorktreeStatus = Effect.fn("projectWorktreeStatus")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  fileSystem: FileSystem.FileSystem,
  workspaceRoot: string,
  worktreePath: string,
) {
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const listed = yield* git.listWorktreePaths(workspaceRoot).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, real)),
    Effect.option,
  );
  if (Option.isNone(listed)) return "unknown" as const;
  return listed.value.includes(yield* real(worktreePath))
    ? ("listed" as const)
    : ("unlisted" as const);
});

/**
 * Whether a thread bound to `worktreePath` still has a checkout to work in. A project that lists no
 * worktrees can only show that its folder is still there.
 */
export const isLiveThreadCheckout = Effect.fn("isLiveThreadCheckout")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  fileSystem: FileSystem.FileSystem,
  workspaceRoot: string,
  worktreePath: string,
) {
  const status = yield* projectWorktreeStatus(git, fileSystem, workspaceRoot, worktreePath);
  if (status !== "unknown") return status === "listed";
  return yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
});
