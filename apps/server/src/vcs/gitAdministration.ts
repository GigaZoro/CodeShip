import { idleInstallName, setupProofName } from "../../../../scripts/lib/worktree-setup-proof.ts";
import { pendingFamilyCheckoutHook } from "./familyWorktreeCheckout.ts";

// What a repository's own folder, or a worktree's private one, may hold when it is deleted. An
// unknown name counts as the only copy of something.

/** Git deletes these when the operation ends. Its autostash is in one of them, or named by it. */
const OPERATIONS: ReadonlyArray<readonly [name: string, operation: string]> = [
  ["MERGE_HEAD", "merge"],
  ["MERGE_AUTOSTASH", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase or git am"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick or revert"],
  ["BISECT_START", "bisect"],
  ["BISECT_LOG", "bisect"],
];
export const unfinishedOperationReason = (names: { readonly has: (name: string) => boolean }) => {
  const found = OPERATIONS.find(([name]) => names.has(name));
  return found === undefined ? null : `has an unfinished ${found[1]}`;
};

const REMADE = new Set([
  "HEAD",
  "index",
  "gitdir",
  "commondir",
  "gc.log",
  // Left behind by finished operations.
  "ORIG_HEAD",
  "FETCH_HEAD",
  "REBASE_HEAD",
  "AUTO_MERGE",
  "COMMIT_EDITMSG",
  "MERGE_MSG",
  "SQUASH_MSG",
  "MERGE_RR",
]);
/** Whether Git makes this file again, or left it behind when an operation ended. */
export const isRemadeByGit = (name: string) =>
  REMADE.has(name) || name.startsWith("sharedindex.") || name.startsWith("fsmonitor--daemon");

const REMADE_IN_WORKTREE = new Set([
  "logs/HEAD",
  "info/sparse-checkout",
  setupProofName,
  pendingFamilyCheckoutHook,
  // Locks and progress notes of the landing, upstream sync and backup scripts. No work is in them.
  "landing.lock",
  "t3-landing-active.json",
  "t3-landing-check.cjs",
  "upstream-sync.json",
  "backup-source",
]);
/** `modules` holds submodule repositories, which have their own check. */
const REMADE_FOLDERS = new RegExp(`^(modules|reftable|${idleInstallName}[^/]*)/`);
/** The same for a file in the private folder of a worktree, by its path in there. */
export const isRemadeInWorktree = (name: string) =>
  isRemadeByGit(name) || REMADE_IN_WORKTREE.has(name) || REMADE_FOLDERS.test(name);

/** Settings that a clone, `git worktree add` or `git sparse-checkout` writes. */
export const REMADE_SETTING =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|worktree|ignorecase|precomposeunicode|symlinks|sparsecheckout|sparsecheckoutcone)|index\.sparse|remote\.[^.\n]+\.(url|fetch)|branch\..+\.(remote|merge)|submodule\..+\.(url|active)|user\.(name|email))$/;
