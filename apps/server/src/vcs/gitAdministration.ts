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
type Submodule = { path: string; url: string; update: string | undefined; shallow: boolean };

/** What "git submodule init" makes of a relative URL using its immediate parent's remote. */
const resolveSubmoduleUrl = (url: string, remote: string) => {
  if (!/^\.\.?\//.test(url)) return url;
  const parts = url.split("/");
  let from = remote.replace(/[\\/]$/, "");
  let separator = "/";
  for (; parts[0] === "." || parts[0] === ".."; parts.shift()) {
    if (parts[0] === ".") continue;
    // In an scp-style URL the path's first component follows a colon, not a slash.
    const slash = Math.max(from.lastIndexOf("/"), from.lastIndexOf("\\"));
    const boundary = slash < 0 ? from.lastIndexOf(":") : slash;
    if (boundary < 0) return null;
    if (slash < 0) separator = ":";
    from = from.slice(0, boundary);
  }
  return (from + separator + parts.join("/")).replace(/\/$/, "");
};

export const declaredSubmodules = (
  settings: ReadonlyArray<Setting>,
  remote: string,
  shared?: ReadonlyMap<string, string>,
) => {
  const values = new Map<string, string>();
  for (const [key, value] of settings) {
    if (values.has(key)) return null;
    values.set(key, value);
  }
  const children = new Map<string, Submodule>();
  for (const [key, path] of values) {
    const name = /^submodule\.(.+)\.path$/s.exec(key)?.[1];
    if (!name) continue;
    const prefix = "submodule." + name;
    const declared = values.get(prefix + ".url");
    if (!path || !declared) return null;
    // Only the outer repository's config survives. Git keeps its initialized URL as-is.
    const url = shared?.get(prefix + ".url") ?? resolveSubmoduleUrl(declared, remote);
    if (!url) return null;
    children.set(name, {
      path,
      url,
      update: values.get(prefix + ".update"),
      shallow: /^(true|yes|on|1)$/i.test(values.get(prefix + ".shallow") ?? ""),
    });
  }
  return children;
};

/** Git probes these filesystem properties when it creates the repository around the submodules too. */
const FILESYSTEM_SETTINGS = [
  "core.filemode",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
];

/** A clone has one origin, and each initialized child takes its settings from this clone's .gitmodules. */
export const privateSubmoduleSetting = (
  settings: ReadonlyArray<Setting>,
  expected: {
    url: string;
    children: ReadonlyMap<string, Submodule>;
    local: ReadonlyMap<string, string>;
    matchesWorktree: (value: string) => boolean;
    shallowBranch: string | undefined;
    sha256: boolean;
    table: boolean;
  },
) => {
  const defaults = new Map<string, string>([
    ["core.repositoryformatversion", expected.sha256 || expected.table ? "1" : "0"],
    ["core.bare", "false"],
    ["core.logallrefupdates", "true"],
    ["remote.origin.url", expected.url],
    ["remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
  ]);
  for (const key of FILESYSTEM_SETTINGS) {
    const value = expected.local.get(key);
    if (value !== undefined) defaults.set(key, value);
  }
  if (expected.sha256) defaults.set("extensions.objectformat", "sha256");
  if (expected.table) defaults.set("extensions.refstorage", "reftable");
  const seen = new Set<string>();
  for (const [key, value] of settings) {
    if (seen.has(key)) return key;
    seen.add(key);
    if (defaults.get(key) === value) continue;
    if (
      key === "remote.origin.fetch" &&
      expected.shallowBranch &&
      value ===
        `+refs/heads/${expected.shallowBranch}:refs/remotes/origin/${expected.shallowBranch}`
    )
      continue;
    if (key === "core.worktree" && expected.matchesWorktree(value)) continue;
    const branch = /^branch\.(.+)\.(remote|merge)$/s.exec(key);
    if (branch && value === (branch[2] === "remote" ? "origin" : "refs/heads/" + branch[1]))
      continue;
    const childKey = /^submodule\.(.+)\.(active|url|update)$/s.exec(key);
    const child = childKey && expected.children.get(childKey[1]!);
    if (child) {
      if (childKey[2] === "active" && value === "true") continue;
      if (childKey[2] === "url" && value === child.url) continue;
      if (
        childKey[2] === "update" &&
        value === child.update &&
        /^(checkout|merge|rebase|none)$/.test(value)
      )
        continue;
    }
    return key;
  }
  return [...defaults.keys()].find((key) => !seen.has(key));
};
