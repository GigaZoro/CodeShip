import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import type * as GitVcsDriver from "./GitVcsDriver.ts";

/**
 * The worktree path, as git lists it, that `worktreePath` resolves to: null when it is not one of
 * the worktrees of the repository at `workspaceRoot` (removed, pruned, or another folder), and
 * undefined when the root lists no worktrees, as a Scratch folder that is no repository does not.
 */
export const findProjectWorktree = Effect.fn("findProjectWorktree")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  fileSystem: FileSystem.FileSystem,
  workspaceRoot: string,
  worktreePath: string,
) {
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const listed = yield* git.listWorktreePaths(workspaceRoot).pipe(Effect.option);
  if (Option.isNone(listed)) return undefined;
  const requested = yield* real(worktreePath);
  for (const candidate of listed.value) {
    if ((yield* real(candidate)) === requested) return candidate;
  }
  return null;
});

/**
 * Where `worktreePath` stands among the worktrees of the repository at `workspaceRoot`: "listed"
 * is a worktree whose directory is there, "unlisted" is not one, and "unknown" means the root
 * lists no worktrees.
 */
const projectWorktreeStatus = Effect.fn("projectWorktreeStatus")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  fileSystem: FileSystem.FileSystem,
  workspaceRoot: string,
  worktreePath: string,
) {
  const found = yield* findProjectWorktree(git, fileSystem, workspaceRoot, worktreePath);
  if (found === undefined) return "unknown" as const;
  return found === null ? ("unlisted" as const) : ("listed" as const);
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

export const reviewCheckoutProblem = Effect.fn("reviewCheckoutProblem")(function* (
  git: GitVcsDriver.GitVcsDriver["Service"],
  target: { readonly path: string; readonly head: string },
) {
  const read = (args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "reviewCheckoutProblem",
        cwd: target.path,
        args,
        timeoutMs: 15_000,
        maxOutputBytes: 1024,
        appendTruncationMarker: true,
      })
      .pipe(Effect.option);
  const status = yield* read(["status", "--porcelain", "--untracked-files=no"]);
  if (Option.isNone(status) || status.value.exitCode !== 0) {
    return "Unable to verify tracked changes in the review target checkout.";
  }
  if (status.value.stdout !== "") return "The review target has uncommitted tracked changes.";
  const head = yield* read(["rev-parse", "HEAD"]);
  if (Option.isNone(head) || head.value.exitCode !== 0) {
    return "Unable to verify HEAD in the review target checkout.";
  }
  return head.value.stdout.trim() === target.head
    ? null
    : `The review target HEAD moved from ${target.head}.`;
});
