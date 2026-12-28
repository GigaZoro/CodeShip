// @effect-diagnostics nodeBuiltinImport:off -- Telling a changed entry from a listed one needs native inode numbers and ctimes.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { checkError } from "../../../../scripts/lib/check-error.ts";
import { windowsSetupHost } from "../../../../scripts/lib/windows-worktree-files.ts";
import { setupMarkers } from "../../../../scripts/lib/worktree-setup-proof.ts";

import { folderHoldersOf, formatFolderHolders } from "../process/windowsFolderHolders.ts";
import { allCompleted, verifySavedPair, type SavedCopy } from "../workspace/worktreeBackup.ts";
import { foldedWorkspacePath } from "../workspace/workspaceLease.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

// Removes a worktree nobody is watching: list each file with the reason it may go, let the caller make
// its last checks, move both folders aside, compare them with the list (any difference moves them back)
// and delete only what was listed. One gap remains: a process that opened a file before the move can
// still write to it after the comparison.

const MAX_ENTRIES = 2_000_000;
const MAX_DEPTH = 128;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const CONCURRENCY = 8;
const INSPECTION_TIMEOUT = "10 minutes";
const COMPARISON_TIMEOUT = "30 minutes";
const INSTALL_REMAINS = /\.t3-removed-installs-[0-9a-f]{8}$/;
const TRANSIENT_WINDOWS_ERRORS: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EBUSY"]);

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

interface RemovalInput {
  readonly operation: string;
  readonly worktreePath: string;
  readonly backup?: { readonly root: string; readonly copies: ReadonlyArray<SavedCopy> };
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly awaitIndexRefresh: GitVcsDriver.GitVcsDriver["Service"]["awaitWorktreeIndexRefresh"];
}

interface Entry {
  readonly relative: string;
  readonly depth: number;
  readonly directory: boolean;
  readonly link: boolean;
  readonly stamp: string;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
  /** Only an install explains this file, and the next setup makes it again. */
  rebuildable: boolean;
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
const gitLine = (output: string) => output.replace(/\r?\n$/, "");

const lstat = (target: string) => NodeFSP.lstat(target, { bigint: true });

const entryOf = (relative: string, stat: NodeFS.BigIntStats): Entry => ({
  relative,
  depth: relative === "" ? 0 : relative.split("/").length,
  directory: stat.isDirectory(),
  link: stat.isSymbolicLink(),
  // Deleting a child changes its folder's times and size, but not which folder it is.
  stamp: [
    stat.dev,
    stat.ino,
    stat.mode,
    ...(stat.isDirectory() ? [] : [stat.size, stat.mtimeNs]),
  ].join("/"),
  ctimeNs: stat.ctimeNs,
  nlink: stat.nlink,
  rebuildable: false,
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
    now.ctimeNs === before.ctimeNs ||
    now.nlink !== before.nlink ||
    (before.rebuildable && now.nlink > 1n));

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

const gitIn = (input: RemovalInput, root: string, directory: string) => {
  const cwd = NodePath.join(root, directory);
  return Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const result = yield* input.execute({
      operation: input.operation,
      cwd,
      args,
      maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
      // As in Git's own removal checks, `core.worktree` must not point these at another folder.
      ...(directory ? {} : { env: { GIT_DIR: NodePath.join(cwd, ".git"), GIT_WORK_TREE: cwd } }),
    });
    if (result.stdoutTruncated || result.stderrTruncated)
      return yield* new StepError({ cause: checkError("Incomplete Git inspection") });
    return result.stdout;
  });
};

/** The checkout's metadata folder, once it is certain that the two belong to each other. */
const findMetadata = Effect.fnUntraced(function* (input: RemovalInput, root: string) {
  const git = gitIn(input, root, "");
  const admin = gitLine(yield* git(["rev-parse", "--absolute-git-dir"]));
  const common = gitLine(yield* git(["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  yield* input.awaitIndexRefresh(admin);
  return yield* settled(async () => {
    const metadata = await NodeFSP.realpath(admin);
    const pointer = gitLine(await NodeFSP.readFile(NodePath.join(metadata, "gitdir"), "utf8"));
    // git-annex makes `.git` a link, so the two sides are compared where they lead.
    const [registered, own, registrations] = await allCompleted([
      NodeFSP.realpath(NodePath.resolve(metadata, pointer)),
      NodeFSP.realpath(NodePath.join(root, ".git")),
      NodeFSP.realpath(NodePath.join(common, "worktrees")),
    ]);
    if (registered !== own || NodePath.dirname(metadata) !== registrations)
      throw checkError("Git does not list this folder as a worktree");
    const lock = await NodeFSP.readFile(NodePath.join(metadata, "locked"), "utf8").catch(absent);
    if (lock !== undefined)
      throw checkError(`The worktree is locked${lock.trim() && `: ${lock.trim()}`}`);
    return { metadata, common: await NodeFSP.realpath(common) };
  });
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
    const index = yield* gitIn(input, root, directory)(["ls-files", "--stage", "-z"]);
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
  const cause = isStepError(error) ? error.cause : error;
  const holders = yield* folderHoldersOf([worktreePath], cause);
  const detail =
    holders.length > 0
      ? formatFolderHolders(holders)
      : cause instanceof Error
        ? cause.message
        : String(cause);
  return `failed to delete '${worktreePath}': ${detail}`;
});

const stopped = Effect.fnUntraced(function* (
  worktreePath: string,
  error: unknown,
  stranded?: string,
) {
  const reason = isRefusal(error) ? error.reason : yield* describeFailure(worktreePath, error);
  return yield* new WorktreeDeletionError({
    worktreePath,
    reason: stranded === undefined ? reason : `${reason}; ${stranded}`,
    refused: isRefusal(error),
    restored: stranded === undefined,
    cause: error,
  });
});

/** Deletes what is still as it was listed. Returns what went wrong; everything else stays. */
const deleteListed = async (
  unlink: typeof NodeFSP.unlink,
  folder: string,
  listed: Inventory,
  signal: AbortSignal,
) => {
  const failures: unknown[] = [];
  const isSameFolder = folderCheck(folder, listed);
  await deepestFirst(listed.values(), signal, async (entry) => {
    const { relative } = entry;
    const target = NodePath.join(folder, relative);
    try {
      if (!(await isSameFolder(entry.directory ? relative : parentOf(relative)))) return;
      if (entry.directory) await NodeFSP.rmdir(target);
      else if (unchanged(entry, await look(folder, relative))) await unlink(target);
    } catch (error) {
      if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST") failures.push(error);
    }
  });
  return failures;
};

/**
 * Deletes the installed packages that removals moved aside. Not with a recursive `fs.rm`: it starts
 * on every file at once, which blocks the event loop for a second in a large install.
 */
export const deleteInstallRemains = Effect.fn("WorktreeDeletion.deleteInstallRemains")(function* (
  parent: string,
) {
  const { unlink } = yield* DeletionFiles;
  const failed = (folder: string) => (error: Refusal | StepError) =>
    Effect.logWarning("Could not delete the installed packages of a removed worktree", {
      folder,
      error,
    });
  const found = yield* settled(async () =>
    ((await NodeFSP.readdir(parent, { withFileTypes: true }).catch(absent)) ?? [])
      .filter((entry) => entry.isDirectory() && INSTALL_REMAINS.test(entry.name))
      .map((entry) => NodePath.join(parent, entry.name)),
  ).pipe(Effect.catch((error) => Effect.as(failed(parent)(error), [])));
  for (const folder of found)
    yield* settled(async (signal) => {
      const listed = await listEntries(folder, signal, (entry) => {
        entry.rebuildable = true;
      });
      const [failure] = await deleteListed(unlink, folder, listed, signal);
      if (failure !== undefined) throw failure;
    }).pipe(Effect.catch(failed(folder)));
});

/**
 * Lists the checkout and returns its removal, which deletes only what was listed. Make the last
 * checks in between, for `submodules` too, so nothing can go that no check saw.
 */
export const prepareUnattendedRemoval = Effect.fn("WorktreeDeletion.prepareUnattendedRemoval")(
  function* (input: RemovalInput) {
    const { backup } = input;
    const { rename, unlink } = yield* DeletionFiles;
    const root = yield* settled(() => NodeFSP.realpath(input.worktreePath));
    const { metadata, common } = yield* findMetadata(input, root);
    const entries = yield* settled((signal) => listEntries(root, signal));
    const metadataEntries = yield* settled((signal) => listEntries(metadata, signal));
    const { tracked, submodules } = yield* readIndexes(input, root, entries);
    const copies = new Map(
      (backup?.copies ?? []).flatMap((copy) => copy.names.map((name) => [name, copy] as const)),
    );
    const { backedUp, installs } = yield* settled(async (signal) => {
      await addDiskSpellings(root, entries, tracked, signal);
      const names = backup ? [...(await listEntries(backup.root, signal)).values()] : [];
      const backedUp = names
        .filter(
          ({ relative, directory }) => !directory && entries.get(relative)?.directory === false,
        )
        .map(({ relative }) => relative);
      const saved = new Set([...tracked, ...backedUp]);
      return { backedUp, installs: explainEntries(entries, saved, submodules) };
    });

    const id = NodeCrypto.randomBytes(4).toString("hex");
    /** Where both folders go. One that is still there after the removal holds something new. */
    const aside = {
      checkout: `${root}.t3-removed-${id}`,
      metadata: NodePath.join(common, `t3-removed-worktree-${id}`),
    };
    const remains = `${root}.t3-removed-installs-${id}`;

    // Metadata first: Git deletes the metadata of a worktree whose checkout is missing.
    const moves = [
      [metadata, aside.metadata],
      [root, aside.checkout],
    ] as const;
    const moved: Array<(typeof moves)[number]> = [];
    const moveAside = settled(async (signal) => {
      for (const move of moves) {
        signal.throwIfAborted();
        await rename(...move);
        moved.unshift(move);
      }
      await compare(aside.checkout, entries, (relative) => relative, signal);
      await compare(
        aside.metadata,
        metadataEntries,
        (name) => NodePath.posix.join(".git", name),
        signal,
      );
      await eachOf(backedUp, signal, (name) =>
        verifySavedPair(
          NodePath.join(aside.checkout, name),
          NodePath.join(backup!.root, name),
          copies.get(name),
        ),
      );
    }).pipe(Effect.timeout(COMPARISON_TIMEOUT));
    const moveBack = Effect.gen(function* () {
      while (moved[0]) {
        const [from, to] = moved[0];
        yield* Effect.tryPromise({
          try: () => rename(to, from),
          catch: (cause) => new StepError({ cause }),
        }).pipe(
          Effect.retry({
            // A virus scanner or an indexer can hold a file for a moment.
            while: ({ cause }) =>
              windowsSetupHost && TRANSIENT_WINDOWS_ERRORS.has(errorCode(cause)),
            schedule: Schedule.exponential("100 millis"),
            times: 6,
          }),
        );
        moved.shift();
      }
      return undefined;
    }).pipe(
      Effect.catch((error) => {
        const places = moved.map(([, to]) => `'${to}'`).join(" and ");
        return Effect.logError("A stopped worktree removal could not move the checkout back", {
          worktreePath: root,
          aside,
          error,
        }).pipe(Effect.as(`it could not be moved back and is complete in ${places}`));
      }),
    );

    // Nothing is put back from here on, so a failure leaves the entry where it was moved to.
    const deleteAside = settled(async (signal) => {
      const taken = new Set<string>();
      if (installs.size > 0) await NodeFSP.mkdir(remains);
      const isSameFolder = folderCheck(aside.checkout, entries);
      for (const install of installs) {
        if (!(await isSameFolder(install))) continue;
        await rename(
          NodePath.join(aside.checkout, install),
          NodePath.join(remains, String(taken.size)),
        ).then(
          () => taken.add(install),
          // Windows keeps a folder in place while a file in it is open. Delete its files one by one.
          () => undefined,
        );
      }
      const left = [...entries].filter(([relative]) => !taken.has(installOf(relative) ?? ""));
      return [
        ...(await deleteListed(unlink, aside.checkout, new Map(left), signal)),
        ...(await deleteListed(unlink, aside.metadata, metadataEntries, signal)),
      ];
    });

    const remove = Effect.uninterruptibleMask((interruptible) =>
      Effect.gen(function* () {
        yield* interruptible(moveAside).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const stranded = yield* moveBack;
              if (!Cause.hasFails(cause))
                return yield* Effect.failCause(cause as Cause.Cause<never>);
              return yield* stopped(input.worktreePath, Cause.squash(cause), stranded);
            }),
          ),
        );
        const failures = yield* deleteAside.pipe(
          Effect.catch((error) => Effect.succeed<ReadonlyArray<unknown>>([error])),
        );
        if (failures.length > 0)
          yield* Effect.logWarning("Some files of a removed worktree could not be deleted", {
            aside,
            count: failures.length,
            error: failures[0],
          });
        // Installed packages take nearly all the time. A later sweep finishes a stopped deletion.
        yield* interruptible(deleteInstallRemains(NodePath.dirname(root)));
      }),
    );
    return {
      /** Populated submodules, as absolute paths. */
      submodules: submodules.map((submodule) => NodePath.join(root, submodule)),
      aside,
      remove,
    };
  },
  (effect, input) =>
    effect.pipe(
      Effect.timeout(INSPECTION_TIMEOUT),
      Effect.catch((error) => stopped(input.worktreePath, error)),
    ),
);
