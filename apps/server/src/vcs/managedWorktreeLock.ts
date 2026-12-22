import { GitCommandError } from "@t3tools/contracts/git";
import { gitOutputLine } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { canonicalize } from "../workspace/workspaceLease.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

/**
 * The reason CodeShip writes on the Git lock of a checkout it manages. A locked checkout survives
 * `git worktree remove -f` and `git worktree prune`; any other reason belongs to a person, and
 * CodeShip never replaces or lifts it.
 */
export const MANAGED_WORKTREE_LOCK_REASON = "codeship:managed";

const LOCK_GIT_TIMEOUT_MS = 15_000;

type Execute = GitVcsDriver.GitVcsDriver["Service"]["execute"];

interface LockTarget {
  readonly operation: string;
  /** A checkout of the same repository; Git resolves `worktreePath` against its worktree list. */
  readonly cwd: string;
  readonly worktreePath: string;
}

/** The admin folder a linked checkout's `.git` file names; null for anything else. */
const linkedAdminDir = Effect.fn("ManagedWorktreeLock.linkedAdminDir")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pointer = yield* fileSystem
    .readFileString(path.join(worktreePath, ".git"))
    .pipe(Effect.orElseSucceed(() => null));
  const line = pointer === null ? "" : gitOutputLine(pointer);
  if (!line.startsWith("gitdir: ")) return null;
  return path.resolve(worktreePath, line.slice("gitdir: ".length));
});

/**
 * Null only when the lock is confirmed absent: Git counts the file's existence as the lock. An
 * unreadable lock reads as an empty reason, which is never ours.
 */
const readLockReason = Effect.fn("ManagedWorktreeLock.readLockReason")(function* (
  adminDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(adminDir, "locked")).pipe(
    Effect.map((text): string | null => text.trim()),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : "")),
  );
});

/**
 * The Git lock on `worktreePath` as the repository's worktree list reports it, so a checkout whose
 * folder is gone (or whose `.git` git-annex replaced) still resolves. Null when unregistered or
 * unlocked.
 */
export const registeredWorktreeLock = Effect.fn("ManagedWorktreeLock.registered")(function* (
  execute: Execute,
  target: LockTarget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = (extra: ReadonlyArray<string>) =>
    execute({
      operation: target.operation,
      cwd: target.cwd,
      args: ["worktree", "list", "--porcelain", ...extra],
      allowNonZeroExit: true,
      timeoutMs: LOCK_GIT_TIMEOUT_MS,
    });
  // `-z` keeps a reason with a newline whole; Git before 2.36 lacks it.
  const nul = yield* list(["-z"]);
  const listed =
    nul.exitCode === 0
      ? nul.stdout
      : yield* list([]).pipe(
          Effect.map((lines) => (lines.exitCode === 0 ? lines.stdout.replaceAll("\n", "\0") : "")),
        );
  const wanted = yield* canonicalize(fileSystem, path, path.resolve(target.worktreePath));
  const fold = (value: string) => (path.sep === "\\" ? value.toLowerCase() : value);
  for (const record of listed.split("\0\0")) {
    const [head, ...fields] = record.split("\0");
    if (!head?.startsWith("worktree ")) continue;
    const entry = head.slice("worktree ".length);
    if (fold(yield* canonicalize(fileSystem, path, path.resolve(entry))) !== fold(wanted)) continue;
    const locked = fields.find((field) => field === "locked" || field.startsWith("locked "));
    return locked === undefined ? null : { entry, reason: locked.slice("locked".length).trim() };
  }
  return null;
});

export type ManagedWorktreeLockState = "locked" | "managed" | "foreign" | "not_linked";

/**
 * Locks a linked checkout for CodeShip unless something already holds it. Reading the lock file
 * first keeps the common case (already locked) free of a Git process.
 */
export const ensureManagedWorktreeLock = Effect.fn("ManagedWorktreeLock.ensure")(function* (
  execute: Execute,
  target: LockTarget,
) {
  const adminDir = yield* linkedAdminDir(target.worktreePath);
  if (adminDir === null) return "not_linked" satisfies ManagedWorktreeLockState;
  const classify = (reason: string): ManagedWorktreeLockState =>
    reason === MANAGED_WORKTREE_LOCK_REASON ? "managed" : "foreign";
  const current = yield* readLockReason(adminDir);
  if (current !== null) return classify(current);
  const result = yield* execute({
    operation: target.operation,
    cwd: target.cwd,
    args: ["worktree", "lock", "--reason", MANAGED_WORKTREE_LOCK_REASON, target.worktreePath],
    allowNonZeroExit: true,
    timeoutMs: LOCK_GIT_TIMEOUT_MS,
  });
  if (result.exitCode === 0) return "locked" satisfies ManagedWorktreeLockState;
  // Git refuses to replace a lock taken after the read above; whoever took it keeps it.
  const raced = yield* readLockReason(adminDir);
  if (raced !== null) return classify(raced);
  return yield* new GitCommandError({
    operation: target.operation,
    command: "git worktree lock",
    cwd: target.cwd,
    detail: result.stderr.trim() || "command failed",
  });
});

/**
 * Lifts CodeShip's own lock right before a vetted removal; a person's lock stays, so Git still
 * refuses the removal. Returns whether a managed lock was lifted.
 */
export const releaseManagedWorktreeLock = Effect.fn("ManagedWorktreeLock.release")(function* (
  execute: Execute,
  target: LockTarget,
) {
  const lock = yield* registeredWorktreeLock(execute, target);
  if (lock?.reason !== MANAGED_WORKTREE_LOCK_REASON) return false;
  yield* execute({
    operation: target.operation,
    cwd: target.cwd,
    args: ["worktree", "unlock", lock.entry],
    timeoutMs: LOCK_GIT_TIMEOUT_MS,
  });
  return true;
});
