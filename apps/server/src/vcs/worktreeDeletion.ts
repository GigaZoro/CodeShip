// @effect-diagnostics nodeBuiltinImport:off -- Comparing entries before unlinking them needs native inode numbers, ctimes and exclusive links.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { checkError } from "../../../../scripts/lib/check-error.ts";
import { windowsSetupHost } from "../../../../scripts/lib/windows-worktree-files.ts";
import { missingSetupPath } from "../../../../scripts/lib/worktree-setup-proof.ts";

import { allCompleted, verifySavedPair, type SavedCopy } from "../workspace/worktreeBackup.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

// Deletes a checkout nobody is watching without losing a file written meanwhile: only entries that
// were listed before the caller's last inspection, each compared again once it is out of reach.
// One gap remains: a process that opened a file before its rename can write after that comparison.

const MAX_ENTRIES = 2_000_000;
const MAX_DEPTH = 128;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const CONCURRENCY = 8;
const INSPECTION_TIMEOUT = "10 minutes";
const DELETION_TIMEOUT = "30 minutes";
const CONCEALED_PREFIX = ".t3-removing-";
const FILE_TYPE_MASK = 0o170000;
const REGULAR_FILE = 0o100000;

/** The two steps that take a file away. Tests replace them to act between steps. */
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
    /** The entry that changed during the removal. Unset when a step failed for another reason. */
    changed: Schema.optional(Schema.String),
    /** Every committed and backed-up file outside an install is at its path again. */
    restored: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const reason =
      this.changed === undefined
        ? "the checkout could not be deleted"
        : `files changed during removal (${this.changed})`;
    return this.restored ? reason : `${reason}; some files could not be put back`;
  }
}
export const isWorktreeDeletionError = Schema.is(WorktreeDeletionError);

class DeletionStepError extends Schema.TaggedError<DeletionStepError>()("DeletionStepError", {
  changed: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}
const isStepError = Schema.is(DeletionStepError);
const entryChanged = (changed: string) => new DeletionStepError({ changed });
const stepFailed = (cause: unknown) =>
  isStepError(cause) ? cause : new DeletionStepError({ cause });

interface DeletionTarget {
  readonly operation: string;
  readonly worktreePath: string;
  /** Populated submodules, as absolute paths. */
  readonly submodules: ReadonlyArray<string>;
  readonly backup?: {
    readonly root: string;
    readonly copies: ReadonlyArray<SavedCopy>;
  };
  /** Setup's record of what it made, kept outside the checkout. */
  readonly setupProof: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}

interface Entry {
  readonly relative: string;
  readonly directory: boolean;
  readonly stamp: string;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
  readonly mode: number;
  rebuildable: boolean;
}

/** An entry deleted together with everything below it. `members` lists parents first. */
interface Unit {
  readonly root: Entry;
  readonly members: Entry[];
}

interface Repository {
  /** Relative to the checkout, `""` for the checkout itself. */
  readonly directory: string;
  /** HEAD, its branch and the staged files, none of which outlive the repository's `.git`. */
  readonly state: string;
  /** A submodule's `.git`. The checkout's own is not part of the inspection. */
  readonly metadata: Unit | undefined;
}

export interface InspectedCheckout {
  readonly root: string;
  readonly stamp: string;
  readonly device: bigint;
  readonly entries: ReadonlyMap<string, Entry>;
  /** Installed packages, which setup makes again. They take nearly all the time. */
  readonly installs: ReadonlyArray<Unit>;
  /** The rest of what setup makes: its result file and its links. */
  readonly setupOutput: ReadonlyArray<Unit>;
  readonly files: ReadonlyArray<Entry>;
  readonly backedUp: ReadonlySet<string>;
  /** The folders that hold `files` or a submodule, parents first. */
  readonly directories: ReadonlyArray<Entry>;
  /** Submodules before the repository that contains them, so the checkout comes last. */
  readonly repositories: ReadonlyArray<Repository>;
}

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;
const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));
const within = (directory: string, name: string) => (directory ? `${directory}/${name}` : name);
/** The outermost `node_modules` folder that an entry is in or is itself. */
const installOf = (relative: string) => /^(?:.*?\/)?node_modules(?=\/|$)/.exec(relative)?.[0];

const lstat = (target: string) => NodeFSP.lstat(target, { bigint: true });

// Deleting a child changes its folder's times and size, but not which folder it is.
const stampOf = (stat: NodeFS.BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, ...(stat.isDirectory() ? [] : [stat.size, stat.mtimeNs])].join(
    "/",
  );

/**
 * A write that puts the old mtime back still changes ctime. So does a hard link added or removed
 * elsewhere, which also changes the link count: installs share their files between checkouts, so
 * for a rebuildable file with several links ctime says nothing.
 */
const unchanged = (entry: Entry, stat: NodeFS.BigIntStats | undefined, renamed = false) =>
  stat !== undefined &&
  stampOf(stat) === entry.stamp &&
  (entry.directory ||
    renamed ||
    stat.ctimeNs === entry.ctimeNs ||
    stat.nlink !== entry.nlink ||
    (entry.rebuildable && stat.nlink > 1n));

/** Settles only when no task is running any more, so nothing is deleted while files are put back. */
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

/** Visits every entry except the checkout's own `.git`, parents before their children. */
const scan = async (
  root: string,
  device: bigint,
  signal: AbortSignal,
  visit: (relative: string, stat: NodeFS.BigIntStats) => void,
) => {
  let count = 0;
  let level = [""];
  for (let depth = 0; level.length > 0; depth++) {
    const next: string[] = [];
    await eachOf(level, signal, async (directory) => {
      for (const name of await NodeFSP.readdir(NodePath.join(root, directory))) {
        signal.throwIfAborted();
        if (!directory && name.toLowerCase() === ".git") continue;
        if (++count > MAX_ENTRIES || depth > MAX_DEPTH)
          throw checkError("Checkout exceeds removal inspection limit");
        const relative = within(directory, name);
        const stat = await lstat(NodePath.join(root, relative)).catch(missingSetupPath);
        if (!stat) throw entryChanged(relative);
        // An overlay reports another device for files only. A mount is a folder on another one.
        if (stat.ino === 0n || (stat.isDirectory() && stat.dev !== device))
          throw checkError("Checkout spans filesystems");
        visit(relative, stat);
        if (stat.isDirectory()) next.push(relative);
      }
    });
    level = next;
  }
};

const deepestFirst = async (
  entries: ReadonlyArray<Entry>,
  signal: AbortSignal,
  run: (entry: Entry) => Promise<void>,
) => {
  const levels = new Map<number, Entry[]>();
  for (const entry of entries) {
    const depth = entry.relative.split("/").length;
    const level = levels.get(depth);
    if (level) level.push(entry);
    else levels.set(depth, [entry]);
  }
  for (const depth of [...levels.keys()].sort((a, b) => b - a))
    await eachOf(levels.get(depth)!, signal, run);
};

/** Unlike `Effect.tryPromise`, an interruption waits until the running file operations settled. */
const settled = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, DeletionStepError>((resume, signal) => {
    const running = run(signal).then(
      (value) => resume(Effect.succeed(value)),
      (error: unknown) => resume(Effect.fail(stepFailed(error))),
    );
    return Effect.promise(() => running);
  });

const repositoryGit = (target: DeletionTarget, root: string, directory: string) => {
  const cwd = NodePath.join(root, directory);
  return Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    options: { readonly allowNonZeroExit?: boolean; readonly stdin?: string } = {},
  ) {
    const result = yield* target.execute({
      operation: target.operation,
      cwd,
      args,
      maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
      // As in Git's own removal checks, `core.worktree` must not point these at another folder.
      ...(directory ? {} : { env: { GIT_DIR: NodePath.join(cwd, ".git"), GIT_WORK_TREE: cwd } }),
      ...options,
    });
    if (result.stdoutTruncated || result.stderrTruncated)
      return yield* stepFailed(checkError("Incomplete Git inspection"));
    return result.stdout;
  });
};

const inspectRepository = Effect.fnUntraced(function* (
  target: DeletionTarget,
  root: string,
  directory: string,
) {
  const git = repositoryGit(target, root, directory);
  const index = yield* git(["ls-files", "--stage", "-z"]);
  // Neither resolves on every HEAD: a submodule can be unborn, and a detached HEAD has no branch.
  const head = yield* git(["rev-parse", "HEAD"], { allowNonZeroExit: true });
  const branch = yield* git(["symbolic-ref", "-q", "HEAD"], { allowNonZeroExit: true });
  return { index, state: [head, branch, index].join("\0") };
});

const listBackup = async (root: string, signal: AbortSignal) => {
  const names = new Set<string>();
  const { dev } = await lstat(root);
  await scan(root, dev, signal, (relative, stat) => {
    if (!stat.isDirectory()) names.add(relative);
  });
  return names;
};

export const inspectCheckout = Effect.fn("WorktreeDeletion.inspectCheckout")(function* (
  target: DeletionTarget,
) {
  const root = yield* settled(() => NodeFSP.realpath(target.worktreePath));
  const submodules = yield* settled(() =>
    allCompleted(
      target.submodules.map(async (submodule) =>
        NodePath.relative(root, await NodeFSP.realpath(submodule)).replaceAll(NodePath.sep, "/"),
      ),
    ),
  );
  const states = new Map<string, string>();
  const kept = new Set<string>();
  // A nested submodule has the longer path.
  for (const directory of [...submodules.toSorted((a, b) => b.length - a.length), ""]) {
    const { index, state } = yield* inspectRepository(target, root, directory);
    states.set(directory, state);
    for (const line of index.split("\0"))
      if (line) kept.add(within(directory, line.slice(line.indexOf("\t") + 1)));
  }
  const { backup } = target;
  const backupNames = backup
    ? yield* settled((signal) => listBackup(backup.root, signal))
    : new Set<string>();
  const { stat, entries } = yield* settled(async (signal) => {
    const stat = await lstat(root);
    const entries = new Map<string, Entry>();
    await scan(root, stat.dev, signal, (relative, found) => {
      entries.set(relative, {
        relative,
        directory: found.isDirectory(),
        stamp: stampOf(found),
        ctimeNs: found.ctimeNs,
        nlink: found.nlink,
        mode: Number(found.mode),
        rebuildable: false,
      });
    });
    return { stat, entries };
  });

  // A backup can hold only the caches that tools keep inside an install. Those go with the install:
  // setup refuses to run where a part of one is left.
  const partlySaved = new Set<string | undefined>();
  for (const { relative, directory } of entries.values())
    if (!directory && !backupNames.has(relative)) partlySaved.add(installOf(relative));
  partlySaved.delete(undefined);
  const backedUp = new Set<string>();
  for (const name of backupNames) {
    if (entries.get(name)?.directory !== false || partlySaved.has(installOf(name))) continue;
    backedUp.add(name);
    kept.add(name);
  }
  const holding = new Set<string>();
  const metadata = new Map<string, Unit>();
  const hold = (relative: string) => {
    for (let folder = parentOf(relative); folder && !holding.has(folder); folder = parentOf(folder))
      holding.add(folder);
  };
  for (const name of kept) if (entries.get(name)?.directory === false) hold(name);
  for (const directory of submodules) hold(within(directory, ".git"));

  const files: Entry[] = [];
  const directories: Entry[] = [];
  const installs: Unit[] = [];
  const setupOutput: Unit[] = [];
  const unitOf = new Map<string, Unit>();
  for (const entry of entries.values()) {
    const above = unitOf.get(parentOf(entry.relative));
    const isKept = kept.has(entry.relative);
    if (above) {
      entry.rebuildable = above.root.rebuildable;
      above.members.push(entry);
      if (entry.directory) unitOf.set(entry.relative, above);
    } else if (holding.has(entry.relative) || (isKept && entry.directory)) {
      directories.push(entry);
    } else if (isKept) {
      files.push(entry);
    } else {
      const unit: Unit = { root: entry, members: [] };
      if (entry.directory) unitOf.set(entry.relative, unit);
      const repository = parentOf(entry.relative);
      if (repository && states.has(repository) && entry.relative.endsWith("/.git")) {
        metadata.set(repository, unit);
      } else {
        entry.rebuildable = true;
        (installOf(entry.relative) === undefined ? setupOutput : installs).push(unit);
      }
    }
  }
  return {
    root,
    stamp: stampOf(stat),
    device: stat.dev,
    entries,
    installs,
    setupOutput,
    files,
    backedUp,
    directories,
    repositories: [...states].map(([directory, state]) => ({
      directory,
      state,
      metadata: metadata.get(directory),
    })),
  } satisfies InspectedCheckout;
}, Effect.timeout(INSPECTION_TIMEOUT));

/** Succeeds once the checkout's folder is gone. Git still has it registered then. */
export const deleteInspectedCheckout = Effect.fn("WorktreeDeletion.deleteInspectedCheckout")(
  function* (checkout: InspectedCheckout, target: DeletionTarget) {
    const { rename, unlink } = yield* DeletionFiles;
    const { root, entries, backedUp } = checkout;
    const { backup } = target;
    const copies = new Map(
      (backup?.copies ?? []).flatMap((copy) => copy.names.map((name) => [name, copy] as const)),
    );
    const at = (relative: string) => NodePath.join(root, relative);
    const concealed = new Map<string, string>();
    const pointers = new Map<string, string>();
    const takenFromBackup: string[] = [];
    let finished = false;

    const compare = async (expected: ReadonlyMap<string, Entry>, signal: AbortSignal) => {
      if (stampOf(await lstat(root)) !== checkout.stamp) throw entryChanged(".");
      const missing = new Set(expected.keys());
      await scan(root, checkout.device, signal, (relative, stat) => {
        const entry = expected.get(relative);
        if (!entry || !unchanged(entry, stat)) throw entryChanged(relative);
        missing.delete(relative);
      });
      for (const relative of missing) throw entryChanged(relative);
    };
    const conceal = async (entry: Entry) => {
      const original = at(entry.relative);
      if (!unchanged(entry, await lstat(original).catch(missingSetupPath)))
        throw entryChanged(entry.relative);
      const aside = NodePath.join(
        NodePath.dirname(original),
        CONCEALED_PREFIX + NodeCrypto.randomUUID(),
      );
      concealed.set(entry.relative, aside);
      await rename(original, aside);
      if (!unchanged(entry, await lstat(aside), true)) throw entryChanged(entry.relative);
      return aside;
    };
    const removeFolder = async (folder: string, relative: string) => {
      try {
        await NodeFSP.rmdir(folder);
      } catch (error) {
        if (errorCode(error) === "ENOTEMPTY") throw entryChanged(relative || ".");
        throw error;
      }
    };
    const deleteUnit = async (unit: Unit, signal: AbortSignal) => {
      const aside = await conceal(unit.root);
      if (unit.root.directory) {
        await deepestFirst(unit.members, signal, async (entry) => {
          const member = aside + entry.relative.slice(unit.root.relative.length);
          if (!unchanged(entry, await lstat(member).catch(missingSetupPath)))
            throw entryChanged(entry.relative);
          if (entry.directory) await removeFolder(member, entry.relative);
          else await unlink(member);
        });
        await removeFolder(aside, unit.root.relative);
      } else await unlink(aside);
      concealed.delete(unit.root.relative);
    };
    const deleteFiles = async (signal: AbortSignal) => {
      // Renaming one name of a file changes the ctime of its others until it is unlinked, so the
      // names of one file take turns. Their stamps are equal.
      const sameFile = Map.groupBy(checkout.files, (entry) => entry.stamp);
      await eachOf(sameFile.values(), signal, async (names) => {
        for (const entry of names) {
          signal.throwIfAborted();
          const folder = parentOf(entry.relative);
          // A folder replaced by a link to its moved original still shows the listed files.
          const real = await NodeFSP.realpath(at(folder)).catch(missingSetupPath);
          if (real === undefined || NodePath.relative(at(folder), real) !== "")
            throw entryChanged(folder);
          const aside = await conceal(entry);
          if (backup && backedUp.has(entry.relative)) {
            await verifySavedPair(
              aside,
              NodePath.join(backup.root, entry.relative),
              copies.get(entry.relative),
            );
            takenFromBackup.push(entry.relative);
          }
          await unlink(aside);
          concealed.delete(entry.relative);
        }
      });
    };
    const readPointer = (directory: string) =>
      NodeFSP.readFile(at(within(directory, ".git")), "utf8");
    const deleteRepository = async (repository: Repository, signal: AbortSignal) => {
      const { directory, metadata } = repository;
      const other = (await NodeFSP.readdir(at(directory))).find((name) => name !== ".git");
      if (other !== undefined) throw entryChanged(within(directory, other));
      const pointer = pointers.get(directory);
      if (pointer !== undefined) {
        if ((await readPointer(directory)) !== pointer)
          throw entryChanged(within(directory, ".git"));
        await unlink(at(within(directory, ".git")));
      } else if (metadata) await deleteUnit(metadata, signal);
      signal.throwIfAborted();
      await removeFolder(at(directory), directory);
      if (!directory) finished = true;
    };

    const deletion = Effect.gen(function* () {
      yield* settled(async (signal) => {
        for (const { directory, metadata } of checkout.repositories)
          if (!metadata?.root.directory) pointers.set(directory, await readPointer(directory));
        await compare(entries, signal);
        // Windows refuses to rename a folder some process works in. Learn that while nothing is gone.
        if (windowsSetupHost) await NodeFSP.rename(root, root);
      });
      yield* settled(async (signal) => {
        for (const unit of checkout.installs) await deleteUnit(unit, signal);
        // An install can take minutes to delete, long enough for someone to come back.
        const remaining = [...entries].filter(
          ([relative, entry]) => !entry.rebuildable || installOf(relative) === undefined,
        );
        await compare(new Map(remaining), signal);
        await deleteFiles(signal);
        // Until here a stopped removal leaves what idle cleanup leaves: setup's record and output
        // without the install. From here on it leaves a checkout that was never set up.
        await NodeFSP.rm(target.setupProof, { force: true });
        for (const unit of checkout.setupOutput) await deleteUnit(unit, signal);
      });
      const remaining = new Set(checkout.directories);
      for (const repository of checkout.repositories) {
        const { directory, state } = repository;
        const folders = [...remaining].filter(
          ({ relative }) => !directory || relative.startsWith(`${directory}/`),
        );
        yield* settled((signal) =>
          deepestFirst(folders, signal, ({ relative }) => removeFolder(at(relative), relative)),
        );
        // The folder of a submodule goes with its repository, not with the one around it.
        for (const folder of folders) remaining.delete(folder);
        for (const folder of remaining) if (folder.relative === directory) remaining.delete(folder);
        if ((yield* inspectRepository(target, root, directory)).state !== state)
          return yield* entryChanged(within(directory, ".git"));
        yield* settled((signal) => deleteRepository(repository, signal));
      }
    });

    // Nothing here replaces a file: one that is back at its path is newer than the copy at hand.
    const putFilesBack = async () => {
      const failed: Array<{ readonly path: string; readonly cause: unknown }> = [];
      const attempt = async (relative: string, run: () => Promise<unknown>, occupied = false) => {
        try {
          await run();
        } catch (cause) {
          if (occupied || errorCode(cause) !== "EEXIST") failed.push({ path: relative, cause });
        }
      };
      for (const { relative, mode } of checkout.directories)
        await attempt(relative, async () => {
          await NodeFSP.mkdir(at(relative));
          await NodeFSP.chmod(at(relative), mode & 0o7777);
        });
      for (const [relative, aside] of concealed)
        await attempt(
          NodePath.relative(root, aside),
          async () => {
            const stat = await lstat(aside).catch(missingSetupPath);
            if (!stat) return;
            const original = at(relative);
            // Windows creates a symbolic link only for a privileged process.
            if (stat.isDirectory() || (windowsSetupHost && stat.isSymbolicLink())) {
              if (await lstat(original).catch(missingSetupPath))
                throw checkError("The original path is taken");
              return NodeFSP.rename(aside, original);
            }
            // macOS links the target of a symbolic link, not the link.
            if (stat.isSymbolicLink())
              await NodeFSP.symlink(await NodeFSP.readlink(aside), original);
            else await NodeFSP.link(aside, original);
            await NodeFSP.unlink(aside);
          },
          true,
        );
      for (const [directory, contents] of pointers)
        await attempt(within(directory, ".git"), () =>
          NodeFSP.writeFile(at(within(directory, ".git")), contents, { flag: "wx" }),
        );
      for (const relative of takenFromBackup)
        await attempt(relative, async () => {
          const saved = NodePath.join(backup!.root, relative);
          const stat = await lstat(saved);
          if (stat.isSymbolicLink())
            return NodeFSP.symlink(await NodeFSP.readlink(saved), at(relative));
          if (!copies.has(relative)) return NodeFSP.link(saved, at(relative));
          await NodeFSP.copyFile(saved, at(relative), NodeFSP.constants.COPYFILE_EXCL);
          await NodeFSP.chmod(at(relative), Number(stat.mode) & 0o7777);
          await NodeFSP.utimes(at(relative), stat.atime, stat.mtime);
        });
      return failed;
    };
    const putCommittedBack = Effect.fnUntraced(function* (directory: string) {
      const git = repositoryGit(target, root, directory);
      const deleted = yield* git(["ls-files", "--deleted", "-z"]);
      if (!deleted) return;
      yield* git(["checkout-index", "-z", "--stdin"], { stdin: deleted });
      yield* settled(async () => {
        for (const name of deleted.split("\0")) {
          const entry = name ? entries.get(within(directory, name)) : undefined;
          if (entry && (entry.mode & FILE_TYPE_MASK) === REGULAR_FILE)
            await NodeFSP.chmod(at(entry.relative), entry.mode & 0o7777);
        }
      });
      if (yield* git(["ls-files", "--deleted", "-z"]))
        return yield* stepFailed(checkError("Committed files are still missing"));
    });
    const putBack = Effect.gen(function* () {
      const failed = yield* settled(putFilesBack);
      for (const { directory } of checkout.repositories.toReversed())
        yield* putCommittedBack(directory);
      if (failed.length === 0) return true;
      yield* Effect.logError("A stopped worktree removal could not put every file back", {
        worktreePath: root,
        failed: failed.slice(0, 20),
        count: failed.length,
      });
      return false;
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("A stopped worktree removal could not put its files back", {
          worktreePath: root,
          error,
        }).pipe(Effect.as(false)),
      ),
    );

    yield* Effect.uninterruptibleMask((interruptible) =>
      interruptible(deletion.pipe(Effect.timeout(DELETION_TIMEOUT))).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            // An interruption can arrive once the folder is gone. There is nothing to undo then.
            const restored = finished || (yield* putBack);
            if (!Cause.hasFails(cause)) return yield* Effect.failCause(cause as Cause.Cause<never>);
            const failure = stepFailed(Cause.squash(cause));
            return yield* new WorktreeDeletionError({
              worktreePath: target.worktreePath,
              ...(failure.changed === undefined ? {} : { changed: failure.changed }),
              restored,
              cause: failure.cause ?? failure,
            });
          }),
        ),
      ),
    );
  },
);
