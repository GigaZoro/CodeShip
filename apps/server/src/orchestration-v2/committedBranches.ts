import * as Effect from "effect/Effect";

import type * as GitManager from "../git/GitManager.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  isMissingGitCwdError,
  parseDefaultBranchFromRemoteHeadRef,
} from "../vcs/GitVcsDriverCore.ts";
import { findRemoteCopy, isBranchName, refreshRemoteBranch } from "./remoteBranches.ts";

/** A shell command a chat ran and what it printed. */
export interface RecordedCommand {
  readonly input: string;
  readonly output: string;
}

/**
 * What a chat's commands show it wrote with git: the branches it committed to or pushed, and the
 * folders those commands named. Visiting a repository records no branch, so it holds nothing.
 */
export interface CommittedWork {
  readonly branches: ReadonlySet<string>;
  readonly folders: ReadonlySet<string>;
}

/**
 * A branch holding commits its repository's default branch has neither as commits nor as changes,
 * and no pull request accounts for.
 */
export interface UnlandedBranch {
  readonly folder: string;
  readonly branch: string;
  readonly tip: string;
}

const WRITES_WITH_GIT = /\bgit\b[\s\S]*\b(?:commit|cherry-pick|revert|push)\b/;
// commit, cherry-pick and revert print `[<branch> <sha>] <subject>`; a detached HEAD prints
// `[detached HEAD <sha>]`, which names no branch and does not match.
const COMMIT_SUMMARY = /^\[([^\s\]]+)(?: \(root-commit\))? [0-9a-f]{7,64}\] /gm;
// push prints one `<from>..<to> <src> -> <dst>` or `* [new branch] <src> -> <dst>` line per
// branch it updated; rejected and up-to-date refs print other words in place of the range.
const PUSH_SUMMARY =
  /^\s*[*+]?\s*(?:\[new branch\]|[0-9a-f]{7,64}\.\.\.?[0-9a-f]{7,64})\s+\S+\s+->\s+(\S+)/gm;
const NAMED_FOLDER = /(?:\bcd|\s-C)\s+(["']?)((?:\/|~[\\/]|[A-Za-z]:[\\/])[^\s"';&|)]+)\1/g;

export function committedWorkOf(
  commands: ReadonlyArray<RecordedCommand>,
  homeDirectory: string,
): CommittedWork {
  const branches = new Set<string>();
  const folders = new Set<string>();
  for (const { input, output } of commands) {
    if (!WRITES_WITH_GIT.test(input)) continue;
    for (const [, branch] of output.matchAll(COMMIT_SUMMARY)) branches.add(branch!);
    for (const [, destination] of output.matchAll(PUSH_SUMMARY)) {
      branches.add(destination!.replace(/^refs\/heads\//, ""));
    }
    for (const [, , folder] of input.matchAll(NAMED_FOLDER)) {
      const expanded = folder!.startsWith("~") ? `${homeDirectory}${folder!.slice(1)}` : folder!;
      folders.add(expanded.length > 1 ? expanded.replace(/[\\/]+$/, "") : expanded);
    }
  }
  return {
    branches: new Set([...branches].filter(isBranchName)),
    folders,
  };
}

// A repository with thousands of stale remote branches still lists within this.
const LISTING_MAX_BYTES = 4 * 1024 * 1024;

interface Listing {
  readonly remoteName: string;
  readonly defaultBranch: string;
  readonly baseRef: string;
  /** The tip of each local and remote-tracking branch, by full ref name. */
  readonly tips: ReadonlyMap<string, string>;
}

/** null: the folder has no repository with a default branch to land on, so it holds nothing. */
type ListingResult = Listing | null | "failed";

const ACCOUNTED_TIPS_REMEMBERED = 1_000;
const REMOTE_HEAD = /^refs\/remotes\/(.+)\/HEAD$/;

type FolderKind = "named" | "searched";

// A remote that was added rather than cloned has no HEAD to name its default branch.
function parseListing(stdout: string): Listing | null {
  const tips = new Map<string, string>();
  const remoteDefaults = new Map<string, string | null>();
  for (const line of stdout.split("\n")) {
    const [tip, ref, symref = ""] = line.split(" ");
    if (!tip || !ref) continue;
    const head = REMOTE_HEAD.exec(ref);
    if (head === null) {
      tips.set(ref, tip);
      if (ref.startsWith("refs/remotes/")) {
        const remote = ref.slice("refs/remotes/".length).split("/")[0]!;
        if (!remoteDefaults.has(remote)) remoteDefaults.set(remote, null);
      }
      continue;
    }
    remoteDefaults.set(head[1]!, parseDefaultBranchFromRemoteHeadRef(symref, head[1]!));
  }
  const remoteName = remoteDefaults.has("origin") ? "origin" : [...remoteDefaults.keys()][0];
  if (remoteName === undefined) return null;
  const defaultBranch =
    remoteDefaults.get(remoteName) ??
    ["main", "master"].find((name) => tips.has(`refs/remotes/${remoteName}/${name}`));
  if (defaultBranch === undefined) return null;
  return {
    remoteName,
    defaultBranch,
    baseRef: `refs/remotes/${remoteName}/${defaultBranch}`,
    tips,
  };
}

interface Dependencies {
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"];
  /** Folder and tip pairs accounted for, kept across checks so each is checked once. */
  readonly accountedTips: Set<string>;
  /** Folders one check lists at most, of each kind, so a sweep's git spawns stay bounded. */
  readonly maxFolders: { readonly named: number; readonly searched: number };
  /**
   * Tips one check looks for on a remote at most, where a branch holding the tip accounts for it
   * too. 0 when only landed work counts, as for settling a chat as finished.
   */
  readonly maxRemoteLooks: number;
}

export interface CommittedBranchCheck {
  /**
   * The first branch, named folders first, with work that its default branch lacks and no pull
   * request (or remote, up to `maxRemoteLooks`) accounts for. "deferred" when a named folder was
   * not read, by failure or the folder cap, so the answer may still change. Searched folders are
   * read while the check has room, and only a branch found there counts.
   */
  readonly findUnlanded: (input: {
    readonly branches: ReadonlySet<string>;
    readonly namedFolders: ReadonlyArray<string>;
    readonly searchedFolders: ReadonlyArray<string>;
  }) => Effect.Effect<UnlandedBranch | null | "deferred">;
}

/**
 * One check per sweep. Each git process blocks the server for about 130 ms on Windows, so a folder
 * is listed with one `for-each-ref`, a branch found there costs one `cherry`, and the default
 * branch is fetched only for work that still looks unlanded. A failed git call never reads as
 * landed, since landed lets a chat settle.
 */
export function makeCommittedBranchCheck({
  driver,
  branchPullRequest,
  accountedTips,
  maxFolders,
  maxRemoteLooks,
}: Dependencies): CommittedBranchCheck {
  const listings = new Map<string, Effect.Effect<ListingResult>>();
  const fetches = new Map<string, Effect.Effect<boolean>>();
  const listed = { named: 0, searched: 0 };
  // Kept out of accountedTips, which checks that need landed work share, and only for this check,
  // since a remote branch can be deleted. Local and remote-tracking refs often repeat a tip.
  const tipsOnRemote = new Set<string>();
  let remoteLooks = 0;
  const memo = <A>(
    cache: Map<string, Effect.Effect<A>>,
    folder: string,
    read: Effect.Effect<A>,
  ) => {
    const existing = cache.get(folder);
    if (existing !== undefined) return existing;
    return Effect.cached(read).pipe(
      Effect.tap((cached) => Effect.sync(() => cache.set(folder, cached))),
      Effect.flatten,
    );
  };

  const readListing = (folder: string) =>
    driver
      .execute({
        operation: "committedBranches.list",
        cwd: folder,
        args: [
          "for-each-ref",
          "--format=%(objectname) %(refname) %(symref)",
          "refs/heads",
          "refs/remotes",
        ],
        maxOutputBytes: LISTING_MAX_BYTES,
      })
      .pipe(
        Effect.map(({ stdout, stdoutTruncated }): ListingResult =>
          stdoutTruncated ? "failed" : parseListing(stdout),
        ),
        Effect.catch((error) =>
          // A folder that is gone or outside any repository has nowhere to land work.
          error.reason === "not_a_repository" || isMissingGitCwdError(error)
            ? Effect.succeed(null)
            : Effect.logWarning("listing the branches a chat committed to failed", {
                folder,
                detail: error.message,
              }).pipe(Effect.as("failed" as const)),
        ),
      );

  // A default branch ahead of its remote in a checkout the chat never named is more likely
  // someone else's work than this chat's.
  const matches = (listing: Listing, branches: ReadonlySet<string>, kind: FolderKind) => {
    const landedTip = listing.tips.get(listing.baseRef);
    return [...branches].flatMap((branch) =>
      kind === "searched" && branch === listing.defaultBranch
        ? []
        : [`refs/heads/${branch}`, `refs/remotes/${listing.remoteName}/${branch}`].flatMap(
            (ref) => {
              const tip = listing.tips.get(ref);
              return tip === undefined || tip === landedTip ? [] : [{ branch, tip }];
            },
          ),
    );
  };

  // `cherry` marks with + each commit whose change the default branch lacks, so work landed by
  // merge, rebase or cherry-pick reads as landed.
  const lacksWork = (folder: string, listing: Listing, tip: string) =>
    driver
      .execute({
        operation: "committedBranches.cherry",
        cwd: folder,
        args: ["cherry", listing.baseRef, tip],
        maxOutputBytes: LISTING_MAX_BYTES,
      })
      .pipe(Effect.map(({ stdout, stdoutTruncated }) => stdoutTruncated || /^\+/m.test(stdout)));

  const fetchDefaultBranch = (folder: string, listing: Listing) =>
    refreshRemoteBranch(driver, {
      cwd: folder,
      remoteName: listing.remoteName,
      remoteBranch: listing.defaultBranch,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const isOnRemote = Effect.fnUntraced(function* (folder: string, branch: string, tip: string) {
    if (remoteLooks >= maxRemoteLooks) return false;
    remoteLooks += 1;
    const copy = yield* findRemoteCopy(driver, { cwd: folder, commit: tip, branch });
    if (copy.status !== "found") return false;
    tipsOnRemote.add(tip);
    return true;
  });

  // As for a chat's own worktree, a pull request at the tip delivers the branch: an open one ships
  // it and a closed one set it aside on purpose. null: nothing accounts for the tip.
  const accountFor = Effect.fnUntraced(
    function* (folder: string, listing: Listing, branch: string, tip: string) {
      // Read here first, so landed work spends no look and is remembered for every later check.
      const unlanded = yield* lacksWork(folder, listing, tip).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (unlanded === false) return "delivered" as const;
      if (yield* isOnRemote(folder, branch, tip)) return "copied" as const;
      if (unlanded === null) return null;
      // The default branch may be behind its remote, so the work may have landed since.
      if (
        (yield* memo(fetches, folder, fetchDefaultBranch(folder, listing))) &&
        !(yield* lacksWork(folder, listing, tip))
      ) {
        return "delivered" as const;
      }
      const pullRequest = yield* branchPullRequest(
        { cwd: folder, branch },
        { freshGitState: true },
      );
      if (pullRequest?.headSha !== tip) return null;
      return pullRequest.state !== "merged" || pullRequest.baseRef === listing.defaultBranch
        ? ("delivered" as const)
        : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const findUnlanded: CommittedBranchCheck["findUnlanded"] = Effect.fnUntraced(function* ({
    branches,
    namedFolders,
    searchedFolders,
  }) {
    if (branches.size === 0) return null;
    const named = new Set(namedFolders);
    let deferred = false;
    for (const folder of new Set([...namedFolders, ...searchedFolders])) {
      const kind: FolderKind = named.has(folder) ? "named" : "searched";
      if (!listings.has(folder)) {
        if (listed[kind] >= maxFolders[kind]) {
          // Only a folder the chat named can leave its answer open.
          if (kind === "named") deferred = true;
          continue;
        }
        listed[kind] += 1;
      }
      const listing = yield* memo(listings, folder, readListing(folder));
      if (listing === "failed" && kind === "named") deferred = true;
      if (listing === null || listing === "failed") continue;
      for (const { branch, tip } of matches(listing, branches, kind)) {
        const key = `${folder}\0${tip}`;
        if (accountedTips.has(key) || tipsOnRemote.has(tip)) continue;
        const account = yield* accountFor(folder, listing, branch, tip);
        if (account === null) return { folder, branch, tip };
        if (account === "copied") continue;
        accountedTips.add(key);
        if (accountedTips.size > ACCOUNTED_TIPS_REMEMBERED) {
          accountedTips.delete(accountedTips.values().next().value!);
        }
      }
    }
    return deferred ? "deferred" : null;
  });

  return { findUnlanded };
}
