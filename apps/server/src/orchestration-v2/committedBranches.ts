import * as Effect from "effect/Effect";

import type * as GitManager from "../git/GitManager.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isBranchName } from "./missingWorktreeBranch.ts";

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
  /** Tips of the local and remote-tracking branches the default branch does not contain. */
  readonly unmerged: ReadonlyMap<string, string>;
}

/** null: the folder has no repository with a default branch to land on, so it holds nothing. */
type ListingResult = Listing | null | "failed";

const ACCOUNTED_TIPS_REMEMBERED = 1_000;

type FolderKind = "named" | "searched";

interface Dependencies {
  readonly driver: GitVcsDriver.GitVcsDriver["Service"];
  readonly branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"];
  /** Folder and tip pairs accounted for, kept across checks so each is checked once. */
  readonly accountedTips: Set<string>;
  /** Folders one check lists at most, of each kind, so a sweep's git spawns stay bounded. */
  readonly maxFolders: { readonly named: number; readonly searched: number };
}

export interface CommittedBranchCheck {
  /**
   * The first of these branches with work its repository's default branch lacks and no pull
   * request accounts for, named folders first. "deferred" when a named folder was not read, by
   * failure or the folder cap, so the answer may still change. Searched folders are read while
   * the check has room, and only a branch found there counts.
   */
  readonly findUnlanded: (input: {
    readonly branches: ReadonlySet<string>;
    readonly namedFolders: ReadonlyArray<string>;
    readonly searchedFolders: ReadonlyArray<string>;
  }) => Effect.Effect<UnlandedBranch | null | "deferred">;
}

/**
 * One check per sweep: each folder is listed once, with one `for-each-ref --no-merged`, and its
 * default branch is fetched only when a listed branch matches. A failed git call never reads as
 * landed, since landed lets a chat settle.
 */
export function makeCommittedBranchCheck({
  driver,
  branchPullRequest,
  accountedTips,
  maxFolders,
}: Dependencies): CommittedBranchCheck {
  const listings = new Map<string, Effect.Effect<ListingResult>>();
  const freshListings = new Map<string, Effect.Effect<ListingResult>>();
  const listed = { named: 0, searched: 0 };
  const memo = (
    cache: Map<string, Effect.Effect<ListingResult>>,
    folder: string,
    read: Effect.Effect<ListingResult>,
  ) => {
    const existing = cache.get(folder);
    if (existing !== undefined) return existing;
    return Effect.cached(read).pipe(
      Effect.tap((cached) => Effect.sync(() => cache.set(folder, cached))),
      Effect.flatten,
    );
  };

  const listUnmerged = (folder: string, remoteName: string, defaultBranch: string) => {
    const baseRef = `refs/remotes/${remoteName}/${defaultBranch}`;
    return driver
      .execute({
        operation: "committedBranches.listUnmerged",
        cwd: folder,
        args: [
          "for-each-ref",
          "--format=%(objectname) %(refname)",
          `--no-merged=${baseRef}`,
          "refs/heads",
          `refs/remotes/${remoteName}`,
        ],
        maxOutputBytes: LISTING_MAX_BYTES,
      })
      .pipe(
        Effect.map(({ stdout, stdoutTruncated }): ListingResult => {
          if (stdoutTruncated) return "failed";
          const unmerged = new Map<string, string>();
          for (const line of stdout.split("\n")) {
            const [tip, ref] = line.split(" ");
            if (tip && ref) unmerged.set(ref, tip);
          }
          return { remoteName, defaultBranch, baseRef, unmerged };
        }),
        Effect.catch((error) =>
          Effect.logWarning("listing the branches a chat committed to failed", {
            folder,
            detail: error.message,
          }).pipe(Effect.as("failed" as const)),
        ),
      );
  };

  const readListing = Effect.fnUntraced(function* (folder: string) {
    // A folder outside any repository, or one with no remote, has nowhere to land work.
    const located = yield* Effect.gen(function* () {
      const remoteName = yield* driver.resolvePrimaryRemoteName(folder);
      let defaultBranch = yield* driver.resolveDefaultBranchName(folder, remoteName);
      // Repositories that were not cloned have no remote HEAD to name the default.
      for (const refName of ["main", "master"]) {
        if (defaultBranch !== null) break;
        if (yield* driver.remoteBranchExists({ cwd: folder, remoteName, refName })) {
          defaultBranch = refName;
        }
      }
      return defaultBranch === null ? null : { remoteName, defaultBranch };
    }).pipe(Effect.orElseSucceed(() => null));
    if (located === null) return null;
    return yield* listUnmerged(folder, located.remoteName, located.defaultBranch);
  });

  // A stale default branch only lists more, so it is fetched once something matches.
  const readFreshListing = (folder: string, listing: Listing) =>
    driver
      .fetchRemoteTrackingBranch({
        cwd: folder,
        remoteName: listing.remoteName,
        remoteBranch: listing.defaultBranch,
      })
      .pipe(
        Effect.ignore,
        Effect.andThen(listUnmerged(folder, listing.remoteName, listing.defaultBranch)),
      );

  // A default branch ahead of its remote in a checkout the chat never named is more likely
  // someone else's work than this chat's.
  const matches = (listing: Listing, branches: ReadonlySet<string>, kind: FolderKind) =>
    [...branches].flatMap((branch) =>
      kind === "searched" && branch === listing.defaultBranch
        ? []
        : [`refs/heads/${branch}`, `refs/remotes/${listing.remoteName}/${branch}`].flatMap(
            (ref) => {
              const tip = listing.unmerged.get(ref);
              return tip === undefined ? [] : [{ branch, tip }];
            },
          ),
    );

  // --no-merged also lists a branch landed by rebase, cherry-pick or squash. As for a chat's own
  // worktree, a pull request at the tip accounts for it: an open one ships it and a closed one set
  // it aside on purpose.
  const accountedFor = Effect.fnUntraced(
    function* (folder: string, listing: Listing, branch: string, tip: string) {
      const cherry = yield* driver.execute({
        operation: "committedBranches.cherry",
        cwd: folder,
        args: ["cherry", listing.baseRef, tip],
        maxOutputBytes: LISTING_MAX_BYTES,
      });
      if (!cherry.stdoutTruncated && !/^\+/m.test(cherry.stdout)) return true;
      const pullRequest = yield* branchPullRequest(
        { cwd: folder, branch },
        { freshGitState: true },
      );
      if (pullRequest?.headSha !== tip) return false;
      return pullRequest.state !== "merged" || pullRequest.baseRef === listing.defaultBranch;
    },
    Effect.orElseSucceed(() => false),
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
      // Only a folder the chat named can leave its answer open.
      const unread = () => {
        if (kind === "named") deferred = true;
      };
      if (!listings.has(folder)) {
        if (listed[kind] >= maxFolders[kind]) {
          unread();
          continue;
        }
        listed[kind] += 1;
      }
      const listing = yield* memo(listings, folder, readListing(folder));
      if (listing === "failed") unread();
      if (listing === null || listing === "failed") continue;
      if (matches(listing, branches, kind).length === 0) continue;
      const fresh = yield* memo(freshListings, folder, readFreshListing(folder, listing));
      if (fresh === null || fresh === "failed") {
        unread();
        continue;
      }
      for (const { branch, tip } of matches(fresh, branches, kind)) {
        const key = `${folder}\0${tip}`;
        if (accountedTips.has(key)) continue;
        if (yield* accountedFor(folder, fresh, branch, tip)) {
          accountedTips.add(key);
          if (accountedTips.size > ACCOUNTED_TIPS_REMEMBERED) {
            accountedTips.delete(accountedTips.values().next().value!);
          }
          continue;
        }
        return { folder, branch, tip };
      }
    }
    return deferred ? "deferred" : null;
  });

  return { findUnlanded };
}
