// @effect-diagnostics nodeBuiltinImport:off - Git index stat data needs bigint lstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { GitCommandError } from "@t3tools/contracts/git";
import { tryLockFile, type FileLock } from "@t3tools/shared/fileLocks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { indexEntryStat, parseIndex, restatIndex, type IndexEntryStat } from "./gitIndexStat.ts";

// A server can only retire copies it built itself. Concurrent drivers in the same
// process share the session directory and its OS-released lock until readers finish.
const session = NodeCrypto.randomUUID();
const SESSION_PREFIX = "session-";
const SESSION_NAME = /^session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const SESSION_LOCK =
  /^session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/;
const LEGACY_BUCKET = /^[0-9a-f]{16}$/;
const STALE_TEMP = /^\.(?:staging|trash)-/;
const sessionLocks = new Map<string, Promise<FileLock>>();
const readers = new Map<string, number>();
const retiring = new Set<string>();

const tryLockSessionFile = async (file: string) => {
  const lock = await tryLockFile(file);
  if (!lock) return null;
  try {
    await NodeFSP.access(file);
    return lock;
  } catch (error) {
    await lock.close();
    // Its last holder removed the file between this open and this lock.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

const lockSession = async (cacheDir: string, file: string) => {
  await NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const lock = await tryLockSessionFile(file);
  if (lock) return lock;
  throw new WorktreeCheckoutCacheError({
    detail: `Could not lock the worktree checkout cache session ${file}`,
  });
};
const REBUILD_AFTER_CHANGED_FILES = 500;
const STAT_BATCH = 512;
const TREE_ID = /^[0-9a-f]{40}$/;
// `<tree>-<fingerprint>`: checkouts of one tree under different settings never replace each other.
const ENTRY_NAME = /^([0-9a-f]{40})-([0-9a-f]{16})$/;
const GIT_FALSE = new Set(["false", "no", "off", "0"]);
const MAX_LIST_BYTES = 256 * 1024 * 1024;
const NULL_OID = "0".repeat(40);
// 2.42 names its system attributes file, which the fingerprint needs; `git hook run` is from 2.36.
const MIN_GIT = [2, 42] as const;
// Settings that change what a checkout writes. Read in the new worktree, so conditional includes apply.
const CHECKOUT_CONFIG =
  "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout)|filter\\.|lfs\\.|extensions\\.)";
// Keeps cache indexes in the one format the stat rewriter reads.
const CACHE_INDEX_CONFIG = [
  "index.version=2",
  "index.skipHash=false",
  "core.splitIndex=false",
  "core.untrackedCache=false",
  "core.fsmonitor=false",
  "core.sparseCheckout=false",
  // Private builds must not run the repository's hooks.
  "core.hooksPath=/dev/null",
  "checkout.workers=0",
].flatMap((setting) => ["-c", setting]);

// How a case- and normalization-insensitive volume such as default APFS compares names.
const foldCase = (file: string) => file.normalize("NFC").toLowerCase();

// `check-attr --all -z` output: any `filter` attribute counts, as `unset` can also name a driver.
function namesFilter(output: string): boolean {
  const fields = output.split("\0");
  for (let index = 1; index < fields.length; index += 3) {
    if (fields[index] === "filter") return true;
  }
  return false;
}

/** Every folder that holds one of `paths`, including the root as "". */
function parentDirectories(paths: Iterable<string>): Set<string> {
  const directories = new Set([""]);
  for (const entryPath of paths) {
    for (let slash = entryPath.lastIndexOf("/"); slash > 0;) {
      const directory = entryPath.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      slash = directory.lastIndexOf("/");
    }
  }
  return directories;
}

class WorktreeCheckoutCacheError extends Schema.TaggedError<WorktreeCheckoutCacheError>()(
  "WorktreeCheckoutCacheError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isWorktreeCheckoutCacheError = Schema.is(WorktreeCheckoutCacheError);

interface CacheEntry {
  readonly directory: string;
  readonly tree: string;
  readonly fingerprint: string;
}

/**
 * Clones a private, Git-written checkout with APFS copy-on-write, then rewrites the index's stat
 * data so Git trusts the clones without re-reading them. An older cached checkout is moved to the
 * requested tree with `read-tree -m -u`. Undefined where the platform cannot clone a folder.
 */
export const makeWorktreeCheckoutCache = Effect.fn("WorktreeCheckoutCache.make")(function* (input: {
  readonly cacheDir: string;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
}) {
  const clone = yield* CheckoutCloner.CheckoutCloner;
  // The stat rewriter assumes POSIX file modes and Git's POSIX stat layout.
  if (clone === undefined || (yield* HostProcess.Platform) === "win32") return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkSpace = yield* HostResources.makeWorkspaceDiskCheck;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const builds = yield* Semaphore.make(1);
  const requests = new Map<string, number>();
  // Bumped by `clear`, so a build that started before it does not publish its result.
  let generation = 0;
  const { cacheDir, execute } = input;
  const sessionName = `${SESSION_PREFIX}${session}`;
  const sessionDir = path.join(cacheDir, sessionName);
  const sessionLockPath = path.join(cacheDir, `${sessionName}.lock`);

  const ensureSessionLock = Effect.tryPromise({
    try: async () => {
      const lock = sessionLocks.get(sessionLockPath) ?? lockSession(cacheDir, sessionLockPath);
      sessionLocks.set(sessionLockPath, lock);
      try {
        await lock;
      } catch (cause) {
        if (sessionLocks.get(sessionLockPath) === lock) sessionLocks.delete(sessionLockPath);
        throw cause;
      }
    },
    catch: (cause) =>
      isWorktreeCheckoutCacheError(cause)
        ? cause
        : new WorktreeCheckoutCacheError({
            detail: `Could not initialize worktree checkout cache session: ${String(cause)}`,
          }),
  });

  const sweepStaleSessions = Effect.fn("WorktreeCheckoutCache.sweepStaleSessions")(function* () {
    const failures: Array<{ readonly session: string; readonly cause: unknown }> = [];
    yield* Effect.tryPromise({
      try: async () => {
        let entries: string[];
        try {
          entries = await NodeFSP.readdir(cacheDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        const foreignSessions = new Set<string>();
        for (const name of entries) {
          const dirMatch = SESSION_NAME.exec(name);
          if (dirMatch) {
            if (name !== sessionName) foreignSessions.add(name);
            continue;
          }
          const lockMatch = SESSION_LOCK.exec(name);
          if (lockMatch) {
            const candidate = `${SESSION_PREFIX}${lockMatch[1]}`;
            if (candidate !== sessionName) foreignSessions.add(candidate);
            continue;
          }
          if (LEGACY_BUCKET.test(name) || STALE_TEMP.test(name)) {
            await NodeFSP.rm(path.join(cacheDir, name), { recursive: true, force: true });
          }
        }
        for (const foreign of foreignSessions) {
          const lockPath = path.join(cacheDir, `${foreign}.lock`);
          // One session that cannot be swept must not keep the others on disk.
          try {
            const lock = await tryLockSessionFile(lockPath);
            if (!lock) continue;
            try {
              await NodeFSP.rm(path.join(cacheDir, foreign), { recursive: true, force: true });
              await NodeFSP.rm(lockPath, { force: true });
            } finally {
              await lock.close();
            }
            await NodeFSP.rm(`${lockPath}-journal`, { force: true });
          } catch (cause) {
            failures.push({ session: foreign, cause });
          }
        }
      },
      catch: (cause) => new WorktreeCheckoutCacheError({ detail: String(cause) }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not sweep stale worktree checkout caches", { cacheDir, cause }),
      ),
    );
    yield* Effect.forEach(
      failures,
      ({ session, cause }) =>
        Effect.logWarning("Could not sweep a stale worktree checkout cache session", {
          cacheDir,
          session,
          cause,
        }),
      { discard: true },
    );
  });

  // A dead session can hold gigabytes, and the server cannot start before this returns.
  const startupSweep = yield* Effect.forkScoped(sweepStaleSessions());

  const git = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) =>
    execute({
      operation: `WorktreeCheckoutCache.git.${operation}`,
      cwd,
      args: ["--no-optional-locks", ...args],
      allowNonZeroExit: true,
      timeoutMs: null,
      ...(env ? { env } : {}),
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)),
      Effect.orElseSucceed(() => null),
    );

  const gitSupported = yield* Effect.cached(
    git("version", homeDirectory, ["version"]).pipe(
      Effect.map((stdout) => {
        const match = stdout?.match(/git version (\d+)\.(\d+)/);
        if (!match) return false;
        const [major, minor] = [Number(match[1]), Number(match[2])];
        return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
      }),
    ),
  );

  const describe = Effect.fn("WorktreeCheckoutCache.describe")(function* (
    cwd: string,
    rev: string,
  ) {
    const stdout = yield* git("describe", cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--show-object-format",
      "--git-path",
      "hooks/post-index-change",
      `${rev}^{commit}`,
      `${rev}^{tree}`,
    ]);
    const [commonDir, objectFormat, indexHook, commit, tree] = stdout?.trim().split("\n") ?? [];
    if (
      !commonDir ||
      objectFormat !== "sha1" ||
      !indexHook ||
      !commit ||
      !tree ||
      !TREE_ID.test(tree)
    ) {
      return null;
    }
    const realCommonDir = yield* fileSystem
      .realPath(commonDir)
      .pipe(Effect.orElseSucceed(() => commonDir));
    const repositoryKey = NodeCrypto.createHash("sha256")
      .update(realCommonDir)
      .digest("hex")
      .slice(0, 16);
    return {
      commonDir,
      commit,
      tree,
      indexHook: path.resolve(cwd, indexHook),
      bucket: path.join(sessionDir, repositoryKey),
    };
  });

  // Empty when `GIT_ATTR_NOSYSTEM` turns the system attributes file off.
  const systemAttributePaths = yield* Effect.cached(
    git("systemAttributes", homeDirectory, ["var", "GIT_ATTR_SYSTEM"]).pipe(
      Effect.map((stdout) => (stdout?.trim() ? [stdout.trim()] : [])),
    ),
  );

  // Null for setups the cache cannot reproduce, such as sparse checkouts.
  const fingerprint = Effect.fn("WorktreeCheckoutCache.fingerprint")(function* (
    cwd: string,
    commonDir: string,
  ) {
    const config =
      (yield* git("fingerprint", cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG])) ?? "";
    const pairs = config
      .split("\0")
      .filter(Boolean)
      .map((pair) => {
        const newline = pair.indexOf("\n");
        return newline < 0
          ? ([pair, ""] as const)
          : ([pair.slice(0, newline), pair.slice(newline + 1)] as const);
      });
    const sparse = pairs.findLast(([key]) => key === "core.sparsecheckout")?.[1];
    if (sparse !== undefined && !GIT_FALSE.has(sparse.toLowerCase())) return null;
    const attributesFile = pairs
      .findLast(([key]) => key === "core.attributesfile")?.[1]
      ?.replace(/^~(?=$|\/)/, homeDirectory);
    // Git reads a relative path from each checkout, which differs between the cache and the worktree.
    if (attributesFile !== undefined && !path.isAbsolute(attributesFile)) return null;
    const attributePaths = [
      ...(yield* systemAttributePaths),
      path.join(commonDir, "info", "attributes"),
      attributesFile ??
        path.join(
          environment.XDG_CONFIG_HOME || path.join(homeDirectory, ".config"),
          "git",
          "attributes",
        ),
    ];
    const attributes = yield* Effect.forEach(attributePaths, (file) =>
      fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
    );
    const hash = NodeCrypto.createHash("sha256").update(config);
    for (const contents of attributes) hash.update("\0").update(contents);
    return hash.digest("hex").slice(0, 16);
  });

  const listEntries = Effect.fn("WorktreeCheckoutCache.listEntries")(function* (bucket: string) {
    const names = yield* fileSystem.readDirectory(bucket).pipe(Effect.orElseSucceed(() => []));
    return names.flatMap((name): CacheEntry[] => {
      const match = ENTRY_NAME.exec(name);
      return match
        ? [{ directory: path.join(bucket, name), tree: match[1]!, fingerprint: match[2]! }]
        : [];
    });
  });

  // Untraced: one stat per tracked file, already covered by the caller's span.
  const statEntries = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
    return yield* Effect.tryPromise({
      try: async () => {
        const stats: Array<IndexEntryStat | undefined> = [];
        for (let start = 0; start < paths.length; start += STAT_BATCH) {
          const batch = await Promise.all(
            paths.slice(start, start + STAT_BATCH).map((entryPath) =>
              NodeFSP.lstat(`${root}/${entryPath}`, { bigint: true }).then(
                indexEntryStat,
                (error) => {
                  if (error?.code === "ENOENT") return undefined;
                  throw error;
                },
              ),
            ),
          );
          stats.push(...batch);
        }
        return stats;
      },
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat ${root}: ${cause}` }),
    });
  });

  /**
   * Writes `target` from the index at `source` with stat data from the files under `root`, and
   * returns what it read. Null when the index or the files cannot be trusted.
   */
  const restate = Effect.fn("WorktreeCheckoutCache.restate")(function* (input: {
    readonly source: string;
    readonly target: string;
    readonly root: string;
    readonly verify: boolean;
  }) {
    const parsed = parseIndex(yield* fileSystem.readFile(input.source));
    if (parsed === null) return null;
    const paths = parsed.entries.map((entry) => entry.path);
    const stats = yield* statEntries(input.root, paths);
    const restated = restatIndex(parsed, stats, { verify: input.verify });
    if (restated === null) return null;
    const temporary = `${input.target}.t3-${NodeCrypto.randomUUID()}`;
    yield* Effect.uninterruptible(
      fileSystem
        .writeFile(temporary, restated)
        .pipe(Effect.andThen(fileSystem.rename(temporary, input.target))),
    );
    return { paths, stats };
  });

  // Untraced: one stat per folder, already covered by the caller's span.
  const directoryTimes = Effect.fnUntraced(function* (
    root: string,
    directories: ReadonlyArray<string>,
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          directories.map((directory) =>
            NodeFSP.lstat(directory === "" ? root : `${root}/${directory}`, { bigint: true }).then(
              (stat) => String(stat.mtimeNs),
              () => "missing",
            ),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not stat folders in ${root}: ${cause}` }),
    });
  });

  // Adding or removing a file changes its folder's mtime, so this catches files the index lacks.
  const recordDirectories = Effect.fn("WorktreeCheckoutCache.recordDirectories")(function* (
    entryDirectory: string,
    recorded: {
      readonly paths: ReadonlyArray<string>;
      readonly stats: ReadonlyArray<IndexEntryStat | undefined>;
    },
  ) {
    const directories = parentDirectories(recorded.paths);
    for (const [index, entryPath] of recorded.paths.entries()) {
      if (recorded.stats[index]?.kind === "directory") directories.add(entryPath);
    }
    // Folders whose names differ only in case share one spelling on disk, which depends on history.
    const folded = new Set([...directories].map((directory) => foldCase(directory)));
    if (folded.size !== directories.size) {
      return yield* new WorktreeCheckoutCacheError({ detail: "folder names differ only in case" });
    }
    const list = [...directories];
    // Backdated, so any later change moves the time even on a filesystem with a coarse clock.
    const root = path.join(entryDirectory, "files");
    yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          list.map((directory) =>
            NodeFSP.utimes(directory === "" ? root : `${root}/${directory}`, 1_000_000, 1_000_000),
          ),
        ),
      catch: (cause) =>
        new WorktreeCheckoutCacheError({ detail: `could not backdate cached folders: ${cause}` }),
    });
    const times = yield* directoryTimes(root, list);
    yield* fileSystem.writeFileString(
      path.join(entryDirectory, "directories"),
      list.map((directory, index) => `${times[index]}\0${directory}\0`).join(""),
    );
  });

  const directoriesUnchanged = Effect.fn("WorktreeCheckoutCache.directoriesUnchanged")(
    function* (entry: CacheEntry) {
      const recorded = (yield* fileSystem.readFileString(path.join(entry.directory, "directories")))
        .split("\0")
        .slice(0, -1);
      const times = recorded.filter((_, index) => index % 2 === 0);
      const directories = recorded.filter((_, index) => index % 2 === 1);
      const current = yield* directoryTimes(path.join(entry.directory, "files"), directories);
      return directories.length > 0 && current.every((time, index) => time === times[index]);
    },
    (effect) => Effect.orElseSucceed(effect, () => false),
  );

  const changedPaths = Effect.fn("WorktreeCheckoutCache.changedPaths")(function* (
    cwd: string,
    from: string,
    to: string,
  ) {
    const stdout = yield* git("changes", cwd, [
      "diff-tree",
      "-r",
      "-z",
      "--name-status",
      "--no-renames",
      from,
      to,
    ]);
    if (stdout === null) return null;
    const fields = stdout.split("\0");
    const added: Array<string> = [];
    const deleted: Array<string> = [];
    // Added or changed: what `read-tree -m -u` writes itself.
    const written: Array<string> = [];
    let count = 0;
    let attributes = false;
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [status, file] = [fields[index]!, fields[index + 1]!];
      count++;
      // `read-tree -m -u` leaves unchanged files alone, even when their attributes changed.
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes = true;
      if (status === "A") added.push(file);
      if (status === "D") deleted.push(file);
      else written.push(file);
    }
    return { count, attributes, added, deleted, written };
  });

  // A smudge filter's output can depend on the environment and the network, as with Git LFS.
  const usesFilter = Effect.fn("WorktreeCheckoutCache.usesFilter")(function* (
    cwd: string,
    bucket: string,
    tree: string,
  ) {
    // An index of the tree lets `check-attr` read its `.gitattributes` on any Git version.
    const index = path.join(bucket, `.attributes-${NodeCrypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    const run = (args: ReadonlyArray<string>, stdin?: string) =>
      execute({
        operation: "WorktreeCheckoutCache.git.filters",
        cwd,
        args,
        env,
        allowNonZeroExit: true,
        maxOutputBytes: MAX_LIST_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
    return yield* Effect.gen(function* () {
      if ((yield* run([...CACHE_INDEX_CONFIG, "read-tree", tree])) === null) return true;
      const files = yield* run(["ls-files", "-z"]);
      if (files === null) return true;
      const output = yield* run(["check-attr", "--cached", "--all", "-z", "--stdin"], files);
      return output === null || namesFilter(output);
    }).pipe(
      Effect.orElseSucceed(() => true),
      Effect.ensuring(fileSystem.remove(index).pipe(Effect.ignore)),
    );
  });

  // Attributes come from the cloned `.gitattributes` files, which the move leaves unchanged.
  const writesWithFilter = Effect.fn("WorktreeCheckoutCache.writesWithFilter")(function* (
    cwd: string,
    files: ReadonlyArray<string>,
  ) {
    if (files.length === 0) return false;
    const output = yield* execute({
      operation: "WorktreeCheckoutCache.git.filters",
      cwd,
      args: ["check-attr", "--all", "-z", "--stdin"],
      stdin: files.map((file) => `${file}\0`).join(""),
      allowNonZeroExit: true,
      maxOutputBytes: MAX_LIST_BYTES,
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)),
      Effect.orElseSucceed(() => null),
    );
    return output === null || namesFilter(output);
  });

  // Renamed first so nothing clones a half-deleted checkout; deleting a large one takes seconds.
  const discard = Effect.fn("WorktreeCheckoutCache.discard")(
    function* (target: string) {
      const trashed = `${target}.trash-${NodeCrypto.randomUUID()}`;
      yield* fileSystem.rename(target, trashed);
      yield* fileSystem.remove(trashed, { recursive: true });
    },
    // Uninterruptible: deleting is not resumable, and a half-deleted folder must not be left named.
    (effect) => Effect.ignore(Effect.uninterruptible(effect)),
  );

  const gitDirOf = Effect.fn("WorktreeCheckoutCache.gitDirOf")(function* (worktreePath: string) {
    const contents = yield* fileSystem.readFileString(path.join(worktreePath, ".git"));
    const gitDir = contents.match(/^gitdir: (.+)$/m)?.[1];
    if (gitDir === undefined) {
      return yield* new WorktreeCheckoutCacheError({
        detail: `${worktreePath} is not a linked worktree`,
      });
    }
    return path.resolve(worktreePath, gitDir.trim());
  });

  /**
   * Creates the worktree from the cache. False means nothing was created and the caller should
   * run `git worktree add`; any partial worktree has been removed again, and one that could not be
   * fails this instead. `register` is the caller's own `git worktree add --no-checkout`; its
   * failure passes through to the caller.
   */
  interface CheckoutRequest {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly refName: string;
    readonly checkoutWorkers: string;
    readonly lockReason?: string | undefined;
    readonly register: Effect.Effect<unknown, GitCommandError>;
  }

  const cloneInto = Effect.fn("WorktreeCheckoutCache.cloneInto")(function* (
    input: CheckoutRequest,
    requested: NonNullable<Effect.Success<ReturnType<typeof describe>>>,
  ) {
    const worktreePath = path.resolve(input.cwd, input.worktreePath);
    const entries = yield* listEntries(requested.bucket);
    if (entries.length === 0) return false;
    // A clone only works within one volume.
    const parent = path.dirname(worktreePath);
    yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
    const [bucketInfo, parentInfo] = yield* Effect.all([
      fileSystem.stat(requested.bucket),
      fileSystem.stat(parent),
    ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
    if (bucketInfo === null || parentInfo === null || bucketInfo.dev !== parentInfo.dev) {
      return false;
    }

    const populate = Effect.gen(function* () {
      // What Git checked out, which can differ from `requested` when a tag shares the branch name.
      const target = yield* describe(worktreePath, "HEAD");
      if (target === null || (yield* fileSystem.exists(target.indexHook))) return null;
      const worktreeFingerprint = yield* fingerprint(worktreePath, target.commonDir);
      if (worktreeFingerprint === null) return null;
      const compatible = entries.filter((entry) => entry.fingerprint === worktreeFingerprint);
      let base = compatible.find((entry) => entry.tree === target.tree);
      let changes: Effect.Success<ReturnType<typeof changedPaths>> = null;
      for (const entry of base === undefined ? compatible : []) {
        changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
        if (changes !== null && !changes.attributes) {
          base = entry;
          break;
        }
      }
      if (base === undefined) return null;
      // A cached file changed after Git wrote it; never hand it out again.
      const reject = (entry: CacheEntry) =>
        Effect.logWarning("Worktree checkout cache entry changed; keeping it for inspection", {
          tree: entry.tree,
        }).pipe(Effect.as(null));
      if (!(yield* directoriesUnchanged(base))) return yield* reject(base);

      const files = path.join(base.directory, "files");
      // The worktree folder already holds Git's `.git` file, so its entries are cloned one by one.
      yield* Effect.forEach(
        yield* fileSystem.readDirectory(files),
        (name) => clone(path.join(files, name), path.join(worktreePath, name)),
        { discard: true },
      );
      // Checked again: a file added during the clone would otherwise come along unnoticed.
      if (!(yield* directoriesUnchanged(base))) return yield* reject(base);
      // A tracked hooks folder only exists once the files do; Git would have run this hook.
      if (yield* fileSystem.exists(target.indexHook)) return null;
      const restated = yield* restate({
        source: path.join(base.directory, "index"),
        target: path.join(yield* gitDirOf(worktreePath), "index"),
        root: worktreePath,
        verify: true,
      });
      if (restated === null) return yield* reject(base);
      if (base.tree === target.tree || changes === null) return target;
      // On a case-insensitive volume an added path can land on a file the cached tree kept.
      const deleted = new Set(changes.deleted);
      const kept = restated.paths.filter((file) => !deleted.has(file));
      const names = new Set(kept.map((file) => foldCase(file)));
      // A new folder whose name differs only in case would keep the cached spelling.
      const keptFolders = parentDirectories(kept);
      for (const [index, file] of restated.paths.entries()) {
        if (restated.stats[index]?.kind === "directory" && !deleted.has(file))
          keptFolders.add(file);
      }
      const spellings = new Map(
        [...keptFolders].map((directory) => [foldCase(directory), directory]),
      );
      for (const file of changes.added) {
        if (names.has(foldCase(file))) return null;
        names.add(foldCase(file));
        for (const directory of parentDirectories([file])) {
          const existing = spellings.get(foldCase(directory));
          if (existing !== undefined && existing !== directory) return null;
          spellings.set(foldCase(directory), directory);
        }
      }
      // A smudge filter run here would see the cached index, not the one Git builds from scratch.
      if (yield* writesWithFilter(worktreePath, changes.written)) return null;
      // Hooks off: a hook the move adds runs with Git's checkout environment there, so its
      // presence afterwards means the caller falls back to that checkout.
      const moved = yield* git("update", worktreePath, [
        "-c",
        `checkout.workers=${input.checkoutWorkers}`,
        "-c",
        "core.hooksPath=/dev/null",
        "read-tree",
        "-m",
        "-u",
        base.tree,
        target.tree,
      ]);
      if (moved === null || (yield* fileSystem.exists(target.indexHook))) return null;
      return target;
    });
    const rollback = (
      input.lockReason
        ? git("unlockRollback", input.cwd, ["worktree", "unlock", "--", worktreePath])
        : Effect.void
    ).pipe(
      Effect.andThen(
        git("rollback", input.cwd, ["worktree", "remove", "--force", "--", worktreePath]),
      ),
      Effect.map((removed) => removed !== null),
      Effect.tap((removed) =>
        removed
          ? Effect.void
          : Effect.logWarning("could not remove a partially created worktree", { worktreePath }),
      ),
    );
    // Registration and the rollback that undoes it can't be separated by an interruption.
    const target = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* input.register;
        const populated = yield* restore(populate).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("worktree checkout cache failed; using git worktree add", {
              cause,
            }).pipe(Effect.as(null)),
          ),
          Effect.onError(() => rollback),
        );
        if (populated === null && !(yield* rollback)) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.createWorktree",
            command: "git worktree add",
            cwd: input.cwd,
            detail: "git worktree add failed: could not remove the partially created worktree",
          });
        }
        return populated;
      }),
    );
    if (target === null) return false;

    // `git worktree add --no-checkout` skips this hook; a normal add runs it.
    const hook = yield* execute({
      operation: "GitVcsDriver.createWorktree.postCheckout",
      cwd: worktreePath,
      args: [
        "hook",
        "run",
        "--ignore-missing",
        "post-checkout",
        "--",
        NULL_OID,
        target.commit,
        "1",
      ],
      env: { LANGUAGE: "C" },
      allowNonZeroExit: true,
      timeoutMs: null,
    });
    if (hook.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd: input.cwd,
        detail: "git worktree add failed: the post-checkout hook failed",
        exitCode: hook.exitCode,
        stderrLength: hook.stderr.length,
      });
    }
    return true;
  });

  /** Caches the tree checked out in `worktreePath`, unless a cached checkout is already close to it. */
  const build = Effect.fn("WorktreeCheckoutCache.build")(function* (
    worktreePath: string,
    generationAtStart: number,
    refName = "HEAD",
  ) {
    if (!(yield* gitSupported)) return;
    const target = yield* describe(worktreePath, refName);
    if (target === null) return;
    const entryFingerprint = yield* fingerprint(worktreePath, target.commonDir);
    if (entryFingerprint === null) return;
    const entryName = `${target.tree}-${entryFingerprint}`;
    yield* ensureSessionLock;
    yield* fileSystem.makeDirectory(target.bucket, { recursive: true, mode: 0o700 });
    const entries = yield* listEntries(target.bucket);
    const compatible = entries.filter((entry) => entry.fingerprint === entryFingerprint);
    if (compatible.some((entry) => entry.tree === target.tree)) return;
    // Skip when a cached checkout is close enough to move forward cheaply.
    let base: CacheEntry | undefined;
    for (const entry of compatible) {
      const changes = yield* changedPaths(worktreePath, entry.tree, target.tree);
      if (changes === null || changes.attributes) continue;
      if (changes.count < REBUILD_AFTER_CHANGED_FILES) return;
      base ??= entry;
    }
    if (yield* usesFilter(worktreePath, target.bucket, target.tree)) return;

    const staging = path.join(target.bucket, `.staging-${NodeCrypto.randomUUID()}`);
    const stagingFiles = path.join(staging, "files");
    const stagingIndex = path.join(staging, "index");
    yield* fileSystem.makeDirectory(staging);
    const withIndex = (args: ReadonlyArray<string>) =>
      git("build", worktreePath, [...CACHE_INDEX_CONFIG, `--work-tree=${stagingFiles}`, ...args], {
        GIT_INDEX_FILE: stagingIndex,
      });

    yield* Effect.gen(function* () {
      let built = false;
      if (base !== undefined && (yield* directoriesUnchanged(base))) {
        const from = base;
        built = yield* Effect.gen(function* () {
          yield* Effect.uninterruptible(clone(path.join(from.directory, "files"), stagingFiles));
          if (!(yield* directoriesUnchanged(from))) return false;
          const restated = yield* restate({
            source: path.join(from.directory, "index"),
            target: stagingIndex,
            root: stagingFiles,
            verify: true,
          });
          if (restated === null) return false;
          return (yield* withIndex(["read-tree", "-m", "-u", from.tree, target.tree])) !== null;
        }).pipe(Effect.orElseSucceed(() => false));
        if (!built) {
          yield* fileSystem.remove(stagingFiles, { recursive: true }).pipe(Effect.ignore);
          yield* fileSystem.remove(stagingIndex).pipe(Effect.ignore);
        }
      }
      if (!built) {
        yield* fileSystem.makeDirectory(stagingFiles);
        if ((yield* withIndex(["read-tree", "--reset", "-u", target.tree])) === null) {
          return yield* new WorktreeCheckoutCacheError({ detail: "git read-tree failed" });
        }
      }
      // Record the files' own stat data; Git leaves racily written entries for a later re-read.
      const recorded = yield* restate({
        source: stagingIndex,
        target: stagingIndex,
        root: stagingFiles,
        verify: false,
      });
      if (recorded === null) {
        return yield* new WorktreeCheckoutCacheError({
          detail: "the cache index has an unsupported format or colliding paths",
        });
      }
      yield* recordDirectories(staging, recorded);
      if (generation !== generationAtStart) {
        return yield* new WorktreeCheckoutCacheError({ detail: "the cache was cleared" });
      }
      yield* Effect.uninterruptible(
        fileSystem.rename(staging, path.join(target.bucket, entryName)),
      );
    }).pipe(Effect.onError(() => discard(staging)));
  });

  const retire = Effect.fn("WorktreeCheckoutCache.retire")(
    function* (bucket: string) {
      for (const entry of yield* listEntries(bucket)) {
        if (!(yield* directoriesUnchanged(entry))) continue;
        const files = yield* fileSystem.readDirectory(entry.directory);
        if (files.some((name) => !["index", "directories", "files"].includes(name))) continue;
        const index = parseIndex(yield* fileSystem.readFile(path.join(entry.directory, "index")));
        if (!index) continue;
        const stats = yield* statEntries(
          path.join(entry.directory, "files"),
          index.entries.map((item) => item.path),
        );
        if (restatIndex(index, stats, { verify: true }) !== null) yield* discard(entry.directory);
      }
      if (yield* fileSystem.exists(bucket)) {
        const names = yield* fileSystem.readDirectory(bucket);
        for (const name of names) {
          if (name.startsWith(".trash-")) yield* discard(path.join(bucket, name));
        }
        const remaining = yield* fileSystem.readDirectory(bucket);
        if (remaining.length === 0)
          yield* Effect.tryPromise({
            try: () => NodeFSP.rmdir(bucket),
            catch: () =>
              new WorktreeCheckoutCacheError({
                detail: "Could not remove the empty checkout cache directory",
              }),
          });
      }
      if (yield* fileSystem.exists(sessionDir)) {
        const remainingBuckets = yield* fileSystem.readDirectory(sessionDir);
        if (remainingBuckets.length === 0) {
          yield* Effect.tryPromise({
            try: () => NodeFSP.rmdir(sessionDir),
            catch: () =>
              new WorktreeCheckoutCacheError({
                detail: "Could not remove the empty checkout cache session directory",
              }),
          }).pipe(Effect.ignore);
        }
      }
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not retire a private checkout copy", { cause }),
    ),
  );

  const create = Effect.fn("WorktreeCheckoutCache.create")(function* (input: CheckoutRequest) {
    const start = generation;
    const key = input.cwd;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => requests.set(key, (requests.get(key) ?? 0) + 1)),
      () =>
        Effect.gen(function* () {
          if (!(yield* gitSupported)) return false;
          const requested = yield* describe(input.cwd, input.refName);
          if (!requested) return false;
          const { bucket } = requested;
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              if (retiring.has(bucket)) return false;
              readers.set(bucket, (readers.get(bucket) ?? 0) + 1);
              return true;
            }),
            (acquired) =>
              Effect.gen(function* () {
                if (!acquired) return false;
                if ((requests.get(key) ?? 0) > 1) {
                  yield* HostResources.withNewWorkspaceDiskReservation(
                    Effect.gen(function* () {
                      if (yield* checkSpace([], bucket, { operation: "checkout" })) return;
                      yield* build(input.cwd, start, input.refName);
                    }).pipe(builds.withPermits(1), Effect.ignoreCause({ log: true })),
                  );
                }
                if (start !== generation) return false;
                return yield* cloneInto(input, requested);
              }),
            (acquired) =>
              Effect.suspend(() => {
                if (!acquired) return Effect.void;
                const remaining = (readers.get(bucket) ?? 1) - 1;
                if (remaining > 0) {
                  readers.set(bucket, remaining);
                  return Effect.void;
                }
                readers.delete(bucket);
                retiring.add(bucket);
                return retire(bucket).pipe(
                  Effect.ensuring(Effect.sync(() => retiring.delete(bucket))),
                );
              }),
          );
        }),
      () =>
        Effect.sync(() => {
          const remaining = (requests.get(key) ?? 1) - 1;
          if (remaining === 0) requests.delete(key);
          else requests.set(key, remaining);
        }),
    );
  });

  // Cancels in-flight publications, sweeps dead sessions/legacy layouts, and removes idle local copies right away.
  const clear = Effect.fn("WorktreeCheckoutCache.clear")(function* () {
    generation++;
    // Its sessions are locked, so the sweep below would skip them while they are still on disk.
    yield* Fiber.await(startupSweep);
    yield* sweepStaleSessions();
    yield* Effect.tryPromise({
      try: async () => {
        let buckets: string[];
        try {
          buckets = await NodeFSP.readdir(sessionDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        for (const name of buckets) {
          const bucketPath = path.join(sessionDir, name);
          if ((readers.get(bucketPath) ?? 0) > 0 || retiring.has(bucketPath)) continue;
          await NodeFSP.rm(bucketPath, { recursive: true, force: true });
        }
        const remaining = await NodeFSP.readdir(sessionDir).catch(() => []);
        if (remaining.length === 0) {
          await NodeFSP.rmdir(sessionDir).catch(() => {});
        }
      },
      catch: (cause) => new WorktreeCheckoutCacheError({ detail: String(cause) }),
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not clear worktree checkout cache", { cacheDir, cause }),
      ),
    );
  });

  return {
    create,
    build: (worktreePath: string) => Effect.suspend(() => build(worktreePath, generation)),
    clear: clear(),
  };
});
