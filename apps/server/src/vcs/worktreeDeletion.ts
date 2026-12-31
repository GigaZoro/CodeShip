// @effect-diagnostics nodeBuiltinImport:off -- Telling a changed entry from a listed one needs native inode numbers and ctimes.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { gitOutputLine } from "@t3tools/shared/git";
import { checkError } from "../../../../scripts/lib/check-error.ts";
import { windowsSetupHost } from "../../../../scripts/lib/windows-worktree-files.ts";
import { setupMarkers } from "../../../../scripts/lib/worktree-setup-proof.ts";

import { folderHoldersOf, formatFolderHolders } from "../process/windowsFolderHolders.ts";
import { allCompleted, verifySavedPair, type SavedCopy } from "../workspace/worktreeBackup.ts";
import { foldedWorkspacePath, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  isRemadeByGit,
  isRemadeInWorktree,
  isSharedIndex,
  SPARSE_SETTING,
  unfinishedOperationReason,
} from "./gitAdministration.ts";
import { intactSharedIndex } from "./worktreeRemoval.ts";

// Removes a worktree nobody is watching. What decides that a file may go is read after the listing, so
// comparing the moved folders with the list covers it too. A record written before the first move lets
// a later run undo or finish what a stop of the server cut. One gap remains: a process that opened a
// file before the move can still write to it after the comparison.

const MAX_ENTRIES = 2_000_000;
const MAX_DEPTH = 128;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const CONCURRENCY = 8;
const INSPECTION_TIMEOUT = "10 minutes";
const COMPARISON_TIMEOUT = "30 minutes";
const TRANSIENT_WINDOWS_ERRORS: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Only a removal makes a folder with this name, so everything in it is an installed package. */
const PACKAGES = "t3-removed-packages";

/** A marker of a running setup is not here: that setup still writes to the checkout. */
export const setupResults: ReadonlySet<string> = new Set([
  `.t3/${setupMarkers.done}`,
  `.t3/${setupMarkers.failed}`,
]);

/** The two steps that take something away. Tests replace them to act between steps. */
export const DeletionFiles = Context.Reference<{
  readonly rename: typeof NodeFSP.rename;
  readonly unlink: typeof NodeFSP.unlink;
}>("t3/vcs/DeletionFiles", {
  defaultValue: () => ({ rename: NodeFSP.rename, unlink: NodeFSP.unlink }),
});

export class WorktreeDeletionError extends Schema.TaggedError<WorktreeDeletionError>()(
  "WorktreeDeletionError",
  {
    worktreePath: Schema.String,
    reason: Schema.String,
    /** The checkout holds something this removal may not delete. False when a step failed. */
    refused: Schema.Boolean,
    /** Nothing was deleted, and the checkout is at its path. */
    restored: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}
export const isWorktreeDeletionError = Schema.is(WorktreeDeletionError);

class Refusal extends Schema.TaggedError<Refusal>()("WorktreeDeletionRefusal", {
  reason: Schema.String,
}) {}
const isRefusal = Schema.is(Refusal);
const entryChanged = (name: string) =>
  new Refusal({ reason: `files changed during removal (${name || "."})` });

class StepError extends Schema.TaggedError<StepError>()("WorktreeDeletionStepError", {
  cause: Schema.Defect(),
}) {}
const isStepError = Schema.is(StepError);
const causeOf = (error: unknown) => (isStepError(error) ? error.cause : error);
const messageOf = (error: unknown) => {
  const cause = causeOf(error);
  return cause instanceof Error ? cause.message : String(cause);
};

interface RemovalInput {
  readonly operation: string;
  readonly worktreePath: string;
  readonly backup?: { readonly root: string; readonly copies: ReadonlyArray<SavedCopy> };
  /** The folder that keeps a record of each removal until it is over. */
  readonly records: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly awaitIndexRefresh: GitVcsDriver.GitVcsDriver["Service"]["awaitWorktreeIndexRefresh"];
}

interface Entry {
  readonly relative: string;
  readonly depth: number;
  readonly directory: boolean;
  readonly link: boolean;
  readonly stamp: string;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
  /** A folder that nothing can be deleted from until somebody changes that. */
  readonly readOnly: boolean;
  /** Only an install explains this file, and the next setup makes it again. */
  rebuildable: boolean;
  sharedIndex: boolean;
}
/** Every entry by its path in the folder, `""` for the folder itself. Parents come first. */
type Inventory = ReadonlyMap<string, Entry>;

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;
const absent = (error: unknown) => {
  if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
  throw error;
};
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const within = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);
/** The outermost `node_modules` folder that an entry is in or is itself. */
const installOf = (relative: string) => /^(?:.*?\/)?node_modules(?=\/|$)/.exec(relative)?.[0];

const lstat = (target: string) => NodeFSP.lstat(target, { bigint: true });

const entryOf = (relative: string, stat: NodeFS.BigIntStats): Entry => ({
  relative,
  depth: relative === "" ? 0 : relative.split("/").length,
  directory: stat.isDirectory(),
  link: stat.isSymbolicLink(),
  // Deleting a child changes its folder's times and size, but not which folder it is.
  stamp: [stat.dev, stat.ino, stat.mode, ...(stat.isDirectory() ? [] : [stat.size])].join("/"),
  mtimeNs: stat.mtimeNs,
  ctimeNs: stat.ctimeNs,
  nlink: stat.nlink,
  readOnly: stat.isDirectory() && (stat.mode & 0o200n) === 0n,
  rebuildable: false,
  sharedIndex: false,
});
const look = async (root: string, relative: string) => {
  const stat = await lstat(NodePath.join(root, relative)).catch(absent);
  return stat && entryOf(relative, stat);
};

/**
 * A write that puts the old mtime back still changes ctime. So does a hard link added or removed
 * elsewhere, which also changes the link count: installs share their files between checkouts, so
 * for a rebuildable file with several links ctime says nothing.
 */
const unchanged = (before: Entry, now: Entry | undefined) =>
  now !== undefined &&
  now.stamp === before.stamp &&
  (before.directory ||
    before.sharedIndex ||
    (now.mtimeNs === before.mtimeNs &&
      (now.ctimeNs === before.ctimeNs ||
        now.nlink !== before.nlink ||
        (before.rebuildable && now.nlink > 1n))));

const verifySharedIndexes = async (root: string, listed: Inventory) => {
  for (const entry of listed.values()) {
    if (entry.sharedIndex && !(await intactSharedIndex(NodePath.join(root, entry.relative))))
      throw entryChanged(entry.relative);
  }
};

/** Settles only when no task is running any more, so nothing moves back under a running one. */
const eachOf = async <T>(
  items: Iterable<T>,
  signal: AbortSignal,
  run: (item: T) => Promise<void>,
) => {
  const queue = items[Symbol.iterator]();
  let stopped = false;
  await allCompleted(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let item = queue.next(); !item.done && !stopped; item = queue.next()) {
        try {
          signal.throwIfAborted();
          await run(item.value);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }),
  );
};

/** Unlike `Effect.tryPromise`, an interruption waits until the running file operations settled. */
const settled = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, Refusal | StepError>((resume, signal) => {
    const running = run(signal).then(
      (value) => resume(Effect.succeed(value)),
      (cause: unknown) => resume(Effect.fail(isRefusal(cause) ? cause : new StepError({ cause }))),
    );
    return Effect.promise(() => running);
  });

/** `onEntry` runs during the listing: a loop over a whole install would block the event loop. */
const listEntries = async (
  root: string,
  signal: AbortSignal,
  onEntry?: (entry: Entry) => void,
): Promise<Inventory> => {
  const entries = new Map<string, Entry>();
  const add = (entry: Entry) => {
    onEntry?.(entry);
    entries.set(entry.relative, entry);
  };
  const top = await lstat(root);
  if (!top.isDirectory()) throw entryChanged("");
  add(entryOf("", top));
  let level = [""];
  for (let depth = 0; level.length > 0; depth++) {
    const next: string[] = [];
    await eachOf(level, signal, async (directory) => {
      for (const name of await NodeFSP.readdir(NodePath.join(root, directory))) {
        signal.throwIfAborted();
        if (entries.size > MAX_ENTRIES || depth > MAX_DEPTH)
          throw checkError("Checkout exceeds removal inspection limit");
        const relative = within(directory, name);
        const stat = await lstat(NodePath.join(root, relative)).catch(absent);
        if (!stat) throw entryChanged(relative);
        // An overlay reports another device for files only. A mount is a folder on another one.
        if (stat.ino === 0n || (stat.isDirectory() && stat.dev !== top.dev))
          throw checkError("Checkout spans filesystems");
        add(entryOf(relative, stat));
        if (stat.isDirectory()) next.push(relative);
      }
    });
    level = next;
  }
  return entries;
};

/** Refuses what a deletion could not take, before anything moves. */
const refuseReadOnly =
  (shownAs: (relative: string) => string) =>
  ({ relative, readOnly }: Entry) => {
    if (readOnly) throw new Refusal({ reason: `has a read-only folder (${shownAs(relative)})` });
  };

const compare = async (
  root: string,
  expected: Inventory,
  shownAs: (relative: string) => string,
  signal: AbortSignal,
) => {
  const found = await listEntries(root, signal, (now) => {
    const before = expected.get(now.relative);
    if (!before || !unchanged(before, now)) throw entryChanged(shownAs(now.relative));
  });
  await verifySharedIndexes(root, expected);
  if (found.size === expected.size) return;
  for (const relative of expected.keys())
    if (!found.has(relative)) throw entryChanged(shownAs(relative));
};

/** A folder replaced by a link to its moved original still shows the listed files. */
const folderCheck = (root: string, listed: Inventory) => {
  const checked = new Map<string, Promise<boolean>>();
  const isSameFolder = (relative: string): Promise<boolean> => {
    const known = checked.get(relative);
    if (known) return known;
    const above = relative === "" ? Promise.resolve(true) : isSameFolder(parentOf(relative));
    const same = above.then(
      async (found) => found && unchanged(listed.get(relative)!, await look(root, relative)),
    );
    checked.set(relative, same);
    return same;
  };
  return isSameFolder;
};

const deepestFirst = async (
  entries: Iterable<Entry>,
  signal: AbortSignal,
  run: (entry: Entry) => Promise<void>,
) => {
  const levels = Map.groupBy(entries, ({ depth }) => depth);
  for (const depth of [...levels.keys()].sort((a, b) => b - a))
    await eachOf(levels.get(depth)!, signal, run);
};

const gitIn =
  (input: RemovalInput, cwd: string, env?: Record<string, string>) =>
  (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const result = yield* input.execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
        ...(env && { env }),
      });
      if (result.stdoutTruncated || result.stderrTruncated)
        return yield* new StepError({ cause: checkError("Incomplete Git inspection") });
      return result.stdout;
    });
/** Git that takes `root` for its checkout whatever the configuration says. */
const gitAt = (input: RemovalInput, root: string) =>
  gitIn(input, root, { GIT_DIR: NodePath.join(root, ".git"), GIT_WORK_TREE: root });

interface GitFolders {
  /** What Git keeps for this checkout alone. */
  readonly metadata: string;
  readonly common: string;
}
const findGitFolders = Effect.fnUntraced(function* (input: RemovalInput, root: string) {
  const git = gitAt(input, root);
  const metadata = gitOutputLine(yield* git(["rev-parse", "--absolute-git-dir"]));
  const common = gitOutputLine(
    yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  yield* input.awaitIndexRefresh(metadata);
  return yield* settled(async (): Promise<GitFolders> => ({
    metadata: await NodeFSP.realpath(metadata),
    common: await NodeFSP.realpath(common),
  }));
});

/** `core.worktree` makes Git, and so every check, look at the files of another folder. */
const requireOwnFiles = Effect.fnUntraced(function* (input: RemovalInput, checkout: string) {
  const toplevel = gitOutputLine(yield* gitIn(input, checkout)(["rev-parse", "--show-toplevel"]));
  const used = yield* settled(() => NodeFSP.realpath(toplevel));
  if (used !== checkout)
    return yield* new Refusal({ reason: `Git reads another folder in its place (${used})` });
});

/** Refuses unless Git ties the listed folders to each other and nobody locked them. */
const requireRegistration = Effect.fnUntraced(function* (
  input: RemovalInput,
  root: string,
  { metadata, common }: GitFolders,
  listed: Inventory,
) {
  yield* requireOwnFiles(input, root);
  const own = gitOutputLine(yield* gitAt(input, root)(["rev-parse", "--absolute-git-dir"]));
  yield* settled(async () => {
    const pointer = await NodeFSP.readFile(NodePath.join(metadata, "gitdir"), "utf8").catch(absent);
    const registered = NodePath.resolve(metadata, gitOutputLine(pointer ?? ""));
    const worktrees = await NodeFSP.realpath(NodePath.join(common, "worktrees")).catch(absent);
    // git-annex makes `.git` a link, so only the folder that holds it has to be this one.
    const isRegistered =
      (await NodeFSP.realpath(own)) === metadata &&
      NodePath.dirname(metadata) === worktrees &&
      NodePath.basename(registered) === ".git" &&
      (await NodeFSP.realpath(NodePath.dirname(registered)).catch(absent)) === root;
    if (!isRegistered) throw new Refusal({ reason: "Git does not list this folder as a worktree" });
    if (!listed.has("locked")) return;
    const reason = (await NodeFSP.readFile(NodePath.join(metadata, "locked"), "utf8")).trim();
    throw new Refusal({ reason: `The worktree is locked${reason && `: ${reason}`}` });
  });
});

/** Refuses Git data that only the private folder of this worktree holds, such as a paused rebase. */
const requireNoPrivateData = Effect.fnUntraced(function* (
  input: RemovalInput,
  root: string,
  { metadata, common }: GitFolders,
  listed: Inventory,
) {
  const refuse = (reason: string) => new Refusal({ reason });
  const only = (what: string, name: string) =>
    refuse(`has Git ${what} that only this checkout holds (${name})`);
  const git = gitAt(input, root);
  const hasRefTable = listed.has("reftable");
  // A table shows no names, and `*` stands for the refs that would be files beside `HEAD`.
  const refs = hasRefTable
    ? (yield* git([
        "for-each-ref",
        "--include-root-refs",
        "--format=%(refname)",
        "*",
        "refs/worktree",
        "refs/bisect",
        "refs/rewritten",
      ]))
        .split("\n")
        .filter(Boolean)
    : [];
  const operation = unfinishedOperationReason(new Set([...listed.keys(), ...refs]));
  if (operation !== null) return yield* refuse(operation);
  const settings = "config.worktree";
  for (const [name, { directory, link }] of listed) {
    if (directory || link || name === settings || isRemadeInWorktree(name)) continue;
    // Git puts this file where other tools look for refs.
    if (hasRefTable && name === "refs/heads") continue;
    return yield* only("data", name);
  }
  const ownRef = refs.find((name) => !isRemadeByGit(name));
  if (ownRef !== undefined) return yield* only("data", ownRef);
  if (!listed.has(settings)) return;
  const settingsOf = (folder: string) =>
    git(["config", "--file", NodePath.join(folder, settings), "--list", "-z"]).pipe(
      Effect.map((output) => output.split("\0").filter(Boolean)),
    );
  const nameOf = (setting: string) => setting.split("\n", 1)[0]!;
  const own = (yield* settingsOf(metadata)).filter(
    (setting) => !SPARSE_SETTING.test(nameOf(setting)),
  );
  if (own.length === 0) return;
  // `git worktree add` copies the settings of the main checkout.
  const isShared = yield* settled(
    async () => (await lstat(NodePath.join(common, settings)).catch(absent)) !== undefined,
  );
  const shared = Map.groupBy(isShared ? yield* settingsOf(common) : [], nameOf);
  for (const [name, values] of Map.groupBy(own, nameOf)) {
    const expected = shared.get(name);
    if (expected?.length !== values.length || values.some((value, i) => value !== expected[i]))
      return yield* only("settings", name);
  }
});

/** Tracked names by the path they have in the checkout, and the submodules that have files. */
const readIndexes = Effect.fnUntraced(function* (
  input: RemovalInput,
  root: string,
  entries: Inventory,
) {
  const tracked = new Set<string>();
  const submodules: string[] = [];
  const repositories = [""];
  for (const directory of repositories) {
    const checkout = NodePath.join(root, directory);
    if (directory) yield* requireOwnFiles(input, checkout);
    const git = directory ? gitIn(input, checkout) : gitAt(input, root);
    const index = yield* git(["ls-files", "--stage", "-z"]);
    for (const line of index.split("\0")) {
      if (!line) continue;
      const name = within(directory, line.slice(line.indexOf("\t") + 1));
      if (!line.startsWith("160000 ")) tracked.add(name);
      else if (entries.has(`${name}/.git`)) {
        submodules.push(name);
        repositories.push(name);
      }
    }
  }
  return { tracked, submodules };
});

/** Adds the names that tracked files have on a disk that ignores case or Unicode form. */
const addDiskSpellings = async (
  root: string,
  entries: Inventory,
  tracked: Set<string>,
  signal: AbortSignal,
) => {
  const missing = [...tracked].filter((name) => !entries.has(name));
  if (missing.length === 0) return;
  const spellings = Map.groupBy(entries.values(), ({ relative }) => foldedWorkspacePath(relative));
  await eachOf(missing, signal, async (name) => {
    // A sparse checkout leaves files out. On a disk that tells the names apart, so does this.
    const now = await look(root, name);
    const same = spellings.get(foldedWorkspacePath(name))?.find((entry) => unchanged(entry, now));
    if (same) tracked.add(same.relative);
  });
};

/** Refuses a file that nothing explains. Returns the installs to delete as a whole. */
const explainEntries = (
  entries: Inventory,
  saved: ReadonlySet<string>,
  submodules: ReadonlyArray<string>,
) => {
  const installs = new Set<string>();
  const metadata = new Set([".git", ...submodules.map((submodule) => `${submodule}/.git`)]);
  for (const entry of entries.values()) {
    const { relative } = entry;
    if (metadata.has(parentOf(relative))) metadata.add(relative);
    if (
      metadata.has(relative) &&
      isSharedIndex(NodePath.posix.basename(relative)) &&
      entries.has(within(parentOf(relative), "HEAD"))
    )
      entry.sharedIndex = true;
    // A folder goes only once it is empty, and a link holds no data of its own.
    if (entry.directory || entry.link) continue;
    if (metadata.has(relative) || saved.has(relative) || setupResults.has(relative)) continue;
    const install = installOf(relative);
    if (install === undefined || !entries.get(install)?.directory)
      throw new Refusal({
        reason: `has a file that is neither committed nor backed up (${relative})`,
      });
    entry.rebuildable = true;
    installs.add(install);
  }
  return installs;
};

const describeFailure = Effect.fnUntraced(function* (worktreePath: string, error: unknown) {
  const holders = yield* folderHoldersOf([worktreePath], causeOf(error));
  const detail = holders.length > 0 ? formatFolderHolders(holders) : messageOf(error);
  return `failed to delete '${worktreePath}': ${detail}`;
});

const stopped = Effect.fnUntraced(function* (
  worktreePath: string,
  error: unknown,
  stranded: string | null = null,
) {
  const reason = isRefusal(error) ? error.reason : yield* describeFailure(worktreePath, error);
  return yield* new WorktreeDeletionError({
    worktreePath,
    reason: stranded === null ? reason : `${reason}; ${stranded}`,
    refused: isRefusal(error),
    restored: stranded === null,
    cause: error,
  });
});

/** Deletes what is still as it was listed. Returns what went wrong; everything else stays. */
const deleteListed = async (
  unlink: typeof NodeFSP.unlink,
  folder: string,
  listed: Inventory,
  signal: AbortSignal,
  /** False for an entry that has to stay after all. */
  mayGo: (relative: string) => Promise<boolean> = async () => true,
) => {
  const failures: unknown[] = [];
  const isSameFolder = folderCheck(folder, listed);
  await deepestFirst(listed.values(), signal, async (entry) => {
    const { relative, directory } = entry;
    const target = NodePath.join(folder, relative);
    try {
      if (!(await isSameFolder(directory ? relative : parentOf(relative)))) return;
      if (!(await mayGo(relative))) return;
      if (directory) await NodeFSP.rmdir(target);
      else if (
        unchanged(entry, await look(folder, relative)) &&
        (!entry.sharedIndex || (await intactSharedIndex(target)))
      )
        await unlink(target);
    } catch (error) {
      if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST") failures.push(error);
    }
  });
  return failures;
};

const RemovalRecord = Schema.Struct({
  worktreePath: Schema.String,
  /**
   * In the order they move. Metadata first: Git deletes the metadata of a worktree whose checkout is
   * missing.
   */
  moves: Schema.Array(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      /** Which folder it is. Another one can take its name. */
      identity: Schema.String,
    }),
  ),
  /** Holds the folder for installed packages. The next setup makes them again: they need no list. */
  installs: Schema.String,
  /** The inode of each folder that something moves into, by its path. */
  parents: Schema.Record(Schema.String, Schema.String),
  /**
   * Which folder in `installs` holds them. Null until both folders passed every check: from then on
   * nothing moves back.
   */
  packages: Schema.NullOr(Schema.String),
});
type RemovalRecord = typeof RemovalRecord.Type;
const RemovalRecordJson = Schema.fromJsonString(RemovalRecord);
const encodeRecord = Schema.encodeEffect(RemovalRecordJson);
const decodeRecord = Schema.decodeEffect(RemovalRecordJson);

export interface UnfinishedRemoval {
  /** Null when its record cannot be read. */
  readonly worktreePath: string | null;
  /** Nothing was deleted, so the only copy of something may be where the removal left it. */
  readonly whole: boolean;
  /** What to look at. */
  readonly places: ReadonlyArray<string>;
  readonly reason: string;
}

const inodeOf = async (folder: string) => String((await lstat(folder)).ino);
/** Some file systems give a new folder the inode of a deleted one. */
const identityOf = async (folder: string) => {
  const { ino, birthtimeNs } = await lstat(folder);
  return `${ino}/${birthtimeNs}`;
};

/** Whether a folder is there. Without its disk nobody knows, and a mount point can stay behind. */
const isThere = async ({ parents }: RemovalRecord, folder: string) => {
  const isFound = async () => (await lstat(folder).catch(absent)) !== undefined;
  if (await isFound()) return true;
  const parent = NodePath.dirname(folder);
  if ((await inodeOf(parent)) !== parents[parent])
    throw checkError(`'${parent}' is not the folder it was, its disk may not be connected`);
  // The disk may have come back between the first look and the check of its folder.
  return isFound();
};

/** Forgets a removal that left nothing behind. */
const closeRemoval = (file: string, record: RemovalRecord) =>
  settled(async (): Promise<UnfinishedRemoval | null> => {
    const places: string[] = [];
    for (const folder of [...record.moves.map(({ to }) => to), record.installs])
      if (await isThere(record, folder)) places.push(folder);
    if (places.length > 0)
      return {
        worktreePath: record.worktreePath,
        whole: false,
        places,
        reason: "Holds files that changed during the removal or could not be deleted",
      };
    await NodeFSP.rm(file, { force: true });
    return null;
  });

/** Undoes a removal that has deleted nothing. */
const moveBack = Effect.fnUntraced(function* (record: RemovalRecord) {
  const { rename } = yield* DeletionFiles;
  yield* Effect.tryPromise({
    try: async () => {
      const moved: Array<RemovalRecord["moves"][number]> = [];
      // The metadata alone at its place would look like a worktree whose checkout was deleted.
      for (const move of record.moves.toReversed()) {
        if (await isThere(record, move.to)) {
          if ((await identityOf(move.to)) !== move.identity)
            throw checkError(`'${move.to}' is not the folder that was moved`);
          moved.push(move);
        } else if ((await identityOf(move.from).catch(absent)) !== move.identity)
          throw checkError(`the folder from '${move.from}' is neither there nor at '${move.to}'`);
      }
      // Git gives the place of missing metadata to a new worktree. A checkout that moved back
      // without its own would be on the branch of that one.
      for (const { from } of moved)
        if (await lstat(from).catch(absent)) throw checkError(`'${from}' is taken`);
      for (const { from, to } of moved) {
        // Git deletes its folder of worktrees along with the last one.
        await NodeFSP.mkdir(NodePath.dirname(from), { recursive: true });
        await rename(to, from);
      }
      if (await isThere(record, record.installs)) {
        await NodeFSP.rmdir(NodePath.join(record.installs, PACKAGES)).catch(absent);
        await NodeFSP.rmdir(record.installs);
      }
    },
    catch: (cause) => new StepError({ cause }),
  }).pipe(
    Effect.retry({
      // A virus scanner or an indexer can hold a file for a moment.
      while: ({ cause }) => windowsSetupHost && TRANSIENT_WINDOWS_ERRORS.has(errorCode(cause)),
      schedule: Schedule.exponential("100 millis"),
      times: 6,
    }),
  );
});

/** Why a removal could not be undone, and where the checkout is now. */
const describeStranded = (file: string, record: RemovalRecord, error: unknown) =>
  Effect.promise(async () => {
    const places: string[] = [];
    for (const { to } of record.moves)
      if (await isThere(record, to).catch(() => false)) places.push(`'${to}'`);
    const advice =
      places.length > 0
        ? `Nothing was deleted, look in ${places.join(" and ")}`
        : `Delete '${file}' once it is gone for good`;
    return `it could not be moved back (${messageOf(error)}). ${advice}`;
  });

/**
 * Deletes the installed packages of a removal. Not with a recursive `fs.rm`: it starts on every file
 * at once, which blocks the event loop for a second in a large install.
 */
const deleteInstalls = Effect.fnUntraced(function* (record: RemovalRecord) {
  const { unlink } = yield* DeletionFiles;
  const { installs } = record;
  yield* settled(async (signal) => {
    if (!(await isThere(record, installs))) return;
    const listed = await listEntries(installs, signal, (entry) => {
      entry.rebuildable = true;
    });
    // Whatever somebody put beside the packages or in their place stays, and the folder with it.
    const packages = await identityOf(NodePath.join(installs, PACKAGES)).catch(absent);
    const isOurs = async (name: string) =>
      name === "" ||
      (packages === record.packages && (name === PACKAGES || name.startsWith(`${PACKAGES}/`)));
    const [failure] = await deleteListed(unlink, installs, listed, signal, isOurs);
    if (failure !== undefined) throw failure;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not delete the installed packages of a removed worktree", {
        installs,
        error,
      }),
    ),
  );
});

interface OpenRemoval {
  readonly file: string;
  readonly record: RemovalRecord | null;
  /** Why the record could not be read or the removal not be undone, or null. */
  readonly failure: string | null;
}
const readRecords = Effect.fnUntraced(function* (records: string) {
  const names = yield* settled(
    async () => (await NodeFSP.readdir(records).catch(absent))?.sort() ?? [],
  );
  return yield* Effect.forEach(
    // A stop while a record is written leaves the writer's folder.
    names.filter((name) => name.endsWith(".json")),
    (name) => {
      const file = NodePath.join(records, name);
      return settled(() => NodeFSP.readFile(file, "utf8")).pipe(
        Effect.flatMap(decodeRecord),
        Effect.map((record): OpenRemoval => ({ file, record, failure: null })),
        Effect.catch((error) =>
          Effect.succeed<OpenRemoval>({ file, record: null, failure: messageOf(error) }),
        ),
      );
    },
  );
});

/** Moves back every checkout that a stop of the server left aside before anything was deleted. */
export const undoStoppedRemovals = Effect.fn("WorktreeDeletion.undoStoppedRemovals")(function* (
  records: string,
) {
  const found = yield* readRecords(records).pipe(
    Effect.catch((error) =>
      Effect.succeed<ReadonlyArray<OpenRemoval>>([
        { file: records, record: null, failure: messageOf(error) },
      ]),
    ),
  );
  return yield* Effect.forEach(found, (removal) => {
    const { file, record } = removal;
    if (record === null || record.packages !== null) return Effect.succeed(removal);
    return withWorkspaceLease(record.worktreePath, Effect.uninterruptible(moveBack(record))).pipe(
      Effect.as(removal),
      Effect.catch((error) =>
        describeStranded(file, record, error).pipe(
          Effect.map((failure): OpenRemoval => ({ file, record, failure })),
        ),
      ),
    );
  });
});

/** Undoes or finishes what a stop of the server cut. Returns what somebody has to look at. */
export const recoverRemovals = Effect.fn("WorktreeDeletion.recoverRemovals")(function* (
  records: string,
) {
  const unfinished: UnfinishedRemoval[] = [];
  for (const { file, record, failure } of yield* undoStoppedRemovals(records)) {
    if (record === null || failure !== null) {
      unfinished.push({
        worktreePath: record?.worktreePath ?? null,
        whole: true,
        places: [record?.worktreePath ?? file],
        reason:
          record === null
            ? `Could not read the record of a removal: ${failure}`
            : `A removal was interrupted and ${failure}`,
      });
      continue;
    }
    if (record.packages !== null) yield* deleteInstalls(record);
    const left = yield* closeRemoval(file, record).pipe(
      Effect.catch((error) =>
        Effect.succeed<UnfinishedRemoval>({
          worktreePath: record.worktreePath,
          whole: false,
          places: [record.worktreePath],
          reason: `Could not check what its removal left (${messageOf(error)}). Delete '${file}' once it is gone for good`,
        }),
      ),
    );
    if (left !== null) unfinished.push(left);
  }
  return unfinished;
});

/**
 * Lists the checkout and returns its removal, which deletes only what was listed. Make the last
 * checks in between, for `submodules` too, so nothing can go that no check saw.
 */
export const prepareUnattendedRemoval = Effect.fn("WorktreeDeletion.prepareUnattendedRemoval")(
  function* (input: RemovalInput) {
    const { backup } = input;
    const { rename, unlink } = yield* DeletionFiles;
    const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const root = yield* settled(() => NodeFSP.realpath(input.worktreePath));
    const folders = yield* findGitFolders(input, root);
    const { metadata, common } = folders;
    const inMetadata = (name: string) => NodePath.posix.join(".git", name);
    const entries = yield* settled((signal) =>
      listEntries(
        root,
        signal,
        refuseReadOnly((name) => name || "."),
      ),
    );
    const metadataEntries = yield* settled((signal) =>
      listEntries(metadata, signal, (entry) => {
        refuseReadOnly(inMetadata)(entry);
        entry.sharedIndex =
          isSharedIndex(entry.relative) ||
          (entry.relative.startsWith("modules/") &&
            isSharedIndex(NodePath.posix.basename(entry.relative)));
      }),
    );
    yield* requireRegistration(input, root, folders, metadataEntries);
    yield* requireNoPrivateData(input, root, folders, metadataEntries);
    const { tracked, submodules } = yield* readIndexes(input, root, entries);
    const copies = new Map(
      (backup?.copies ?? []).flatMap((copy) => copy.names.map((name) => [name, copy] as const)),
    );
    const { backedUp, installs } = yield* settled(async (signal) => {
      await addDiskSpellings(root, entries, tracked, signal);
      const saved = backup ? await listEntries(backup.root, signal) : new Map<string, Entry>();
      const backedUp = new Map(
        [...saved].filter(
          ([name, { directory }]) => !directory && entries.get(name)?.directory === false,
        ),
      );
      const explained = new Set([...tracked, ...backedUp.keys()]);
      const installs = explainEntries(entries, explained, submodules);
      await verifySharedIndexes(root, entries);
      await verifySharedIndexes(metadata, metadataEntries);
      return { backedUp, installs };
    });

    const id = NodeCrypto.randomBytes(4).toString("hex");
    const file = NodePath.join(input.records, `${id}.json`);
    const aside = {
      checkout: `${root}.t3-removed-${id}`,
      metadata: NodePath.join(common, `t3-removed-worktree-${id}`),
    };
    const above = NodePath.dirname(root);
    const installsAside = `${root}.t3-removed-installs-${id}`;
    /** Made right before the first move: a folder that took this path since then moves back too. */
    const describeRemoval = settled(async (): Promise<RemovalRecord> => ({
      worktreePath: input.worktreePath,
      moves: [
        { from: metadata, to: aside.metadata, identity: await identityOf(metadata) },
        { from: root, to: aside.checkout, identity: await identityOf(root) },
      ],
      installs: installsAside,
      parents: { [common]: await inodeOf(common), [above]: await inodeOf(above) },
      packages: null,
    }));
    const save = (state: RemovalRecord) =>
      encodeRecord(state).pipe(
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
        Effect.provide(files),
      );
    const moveAside = (moves: RemovalRecord["moves"]) =>
      settled(async (signal) => {
        for (const { from, to } of moves) {
          signal.throwIfAborted();
          await rename(from, to);
        }
        await compare(aside.checkout, entries, (relative) => relative, signal);
        await compare(aside.metadata, metadataEntries, inMetadata, signal);
        await eachOf(backedUp.keys(), signal, (name) =>
          verifySavedPair(
            NodePath.join(aside.checkout, name),
            NodePath.join(backup!.root, name),
            copies.get(name),
          ),
        );
      }).pipe(Effect.timeout(COMPARISON_TIMEOUT));
    /** Every sweep checks a record that stays, so nothing is lost when this one cannot. */
    const close = (state: RemovalRecord) =>
      closeRemoval(file, state).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not check what the removal of a worktree left", {
            file,
            error,
          }).pipe(Effect.as(null)),
        ),
      );
    const undo = Effect.fnUntraced(function* (record: RemovalRecord, cause: Cause.Cause<unknown>) {
      const stranded = yield* moveBack(record).pipe(
        Effect.as(null),
        Effect.catch((error) =>
          Effect.logError("A stopped worktree removal could not move the checkout back", {
            record,
            error,
          }).pipe(Effect.andThen(describeStranded(file, record, error))),
        ),
      );
      if (stranded === null) yield* close(record);
      if (stranded === null && !Cause.hasFails(cause))
        return yield* Effect.failCause(cause as Cause.Cause<never>);
      return yield* stopped(input.worktreePath, Cause.squash(cause), stranded);
    });

    // Nothing is put back from here on, so a failure leaves the entry where it was moved to.
    const deleteAside = settled(async (signal) => {
      const taken = new Set<string>();
      const isSameFolder = folderCheck(aside.checkout, entries);
      for (const install of installs) {
        if (!(await isSameFolder(install))) continue;
        await rename(
          NodePath.join(aside.checkout, install),
          NodePath.join(installsAside, PACKAGES, String(taken.size)),
        ).then(
          () => taken.add(install),
          // Windows keeps a folder in place while a file in it is open. Delete its files one by one.
          () => undefined,
        );
      }
      const left = [...entries].filter(([relative]) => !taken.has(installOf(relative) ?? ""));
      const hasCopy = async (name: string) => {
        const copy = backedUp.get(name);
        return copy === undefined || unchanged(copy, await look(backup!.root, name));
      };
      return [
        ...(await deleteListed(unlink, aside.checkout, new Map(left), signal, hasCopy)),
        ...(await deleteListed(unlink, aside.metadata, metadataEntries, signal)),
      ];
    }).pipe(Effect.catch((error) => Effect.succeed<ReadonlyArray<unknown>>([error])));

    const remove = Effect.uninterruptibleMask((interruptible) =>
      Effect.gen(function* () {
        const record = yield* describeRemoval.pipe(
          Effect.catch((error) => stopped(input.worktreePath, error)),
        );
        const deleting = yield* Effect.gen(function* () {
          yield* save(record);
          yield* interruptible(moveAside(record.moves));
          const packages = yield* settled(async () => {
            const folder = NodePath.join(record.installs, PACKAGES);
            await NodeFSP.mkdir(record.installs);
            await NodeFSP.mkdir(folder);
            return identityOf(folder);
          });
          const state: RemovalRecord = { ...record, packages };
          yield* save(state);
          return state;
        }).pipe(Effect.catchCause((cause) => undo(record, cause)));
        const failures = yield* deleteAside;
        if (failures.length > 0)
          yield* Effect.logWarning("Some files of a removed worktree could not be deleted", {
            aside,
            count: failures.length,
            error: failures[0],
          });
        // Installed packages take nearly all the time. A later sweep finishes a stopped deletion.
        yield* interruptible(deleteInstalls(deleting));
        return yield* close(deleting);
      }),
    );
    return {
      /** Populated submodules, as absolute paths. */
      submodules: submodules.map((submodule) => NodePath.join(root, submodule)),
      /** Returns what it left behind, or null. */
      remove,
    };
  },
  (effect, input) =>
    effect.pipe(
      Effect.timeout(INSPECTION_TIMEOUT),
      Effect.catch((error) => stopped(input.worktreePath, error)),
    ),
);
