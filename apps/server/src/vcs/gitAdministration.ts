import { idleInstallName, setupProofName } from "../../../../scripts/lib/worktree-setup-proof.ts";
import { pendingFamilyCheckoutHook } from "./familyWorktreeCheckout.ts";

// What a repository's own folder, or a worktree's private one, may hold when it is deleted. Whatever
// Git, CodeShip or a remote would not give back counts as the only copy of something.

/**
 * Git deletes these when the operation ends. Its autostash is in one of them, or named by it. Some
 * are files, or refs in a repository that keeps its refs in a table.
 */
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
/**
 * Most of a split index. Git writes it once, as a new file, but sets its times on every read of the
 * index.
 */
export const isSharedIndex = (name: string) =>
  /^sharedindex\.([0-9a-f]{40}|[0-9a-f]{64})$/.test(name);
const FSMONITOR = /^fsmonitor--daemon(\.ipc|\/cookies\/\d+-\d+)$/;
/** Whether Git makes this file or ref again, or left it behind when an operation ended. */
export const isRemadeByGit = (name: string) =>
  REMADE.has(name) || isSharedIndex(name) || FSMONITOR.test(name);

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
const REMADE_FOLDERS = new RegExp(`^(modules|${idleInstallName}(-original|-stage-[^/]+)?)/`);
/** Only Git can list the refs in these. */
const REF_TABLE = /^reftable\/(tables\.list|0x[0-9a-f]{12,16}-0x[0-9a-f]{12,16}-[0-9a-f]{8}\.ref)$/;
/** The same for a file in the private folder of a worktree, by its path in there. */
export const isRemadeInWorktree = (name: string) =>
  isRemadeByGit(name) ||
  REMADE_IN_WORKTREE.has(name) ||
  REMADE_FOLDERS.test(name) ||
  REF_TABLE.test(name);

/** Settings that `git sparse-checkout` writes for one worktree. */
export const SPARSE_SETTING = /^(core\.sparsecheckout(cone)?|index\.sparse)$/;

type Setting = readonly [name: string, value: string];
const valuesOf = (settings: ReadonlyArray<Setting>, name: RegExp) =>
  settings.filter(([found]) => name.test(found)).map(([, value]) => value);
export const remoteUrls = (settings: ReadonlyArray<Setting>) =>
  valuesOf(settings, /^remote\..+\.url$/);
export const submoduleUrls = (settings: ReadonlyArray<Setting>) =>
  valuesOf(settings, /^submodule\..+\.url$/);

/** What `git submodule init` makes of a URL in the `.gitmodules` of a repository with this remote. */
export const resolveSubmoduleUrl = (url: string, remote: string) => {
  if (!/^\.\.?\//.test(url)) return url;
  const parts = url.split("/");
  let from = remote.replace(/[\\/]$/, "");
  for (; parts[0] === "." || parts[0] === ".."; parts.shift())
    if (parts[0] === "..") from = from.replace(/[\\/][^\\/]*$/, "");
  return [from, ...parts].join("/").replace(/\/$/, "");
};

const CLONED_SETTING =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|worktree|ignorecase|precomposeunicode|symlinks)|submodule\..+\.active)$/;
/**
 * The name of a setting that a new clone of this submodule would not have, if there is one.
 * `declared` holds the URLs that the repository around it gives for its submodules.
 */
export const privateSubmoduleSetting = (
  settings: ReadonlyArray<Setting>,
  declared: ReadonlySet<string>,
) => {
  const isCloned = ([name, value]: Setting) => {
    if (CLONED_SETTING.test(name)) return true;
    const [, section, subject, key] =
      /^(remote|branch|submodule)\.(.+)\.([a-z]+)$/s.exec(name) ?? [];
    switch (`${section}.${key}`) {
      case "remote.url":
      case "submodule.url":
        return declared.has(value);
      case "remote.fetch": {
        const [, branch, tracking] = /^\+refs\/heads\/(.+):refs\/remotes\/(.+)$/.exec(value) ?? [];
        return tracking !== undefined && tracking === `${subject}/${branch}`;
      }
      case "branch.remote":
        return settings.some(([found]) => found === `remote.${value}.url`);
      case "branch.merge":
        return value.startsWith("refs/heads/");
      default:
        return false;
    }
  };
  return settings.find((setting) => !isCloned(setting))?.[0];
};
