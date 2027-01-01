import {
  FileRewriteRefusalReason,
  formatFileRewriteRefusedMessage,
} from "@t3tools/contracts/filesystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { realPath, resolveSymlinkTarget } from "@t3tools/shared/symlink";

/** Windows open-file locks block renames; the same codes can mean permanent denial, so bound retries. */
export const isWindowsRenameLock = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

// Bound denial delays to about two seconds: settings saves hold their write lock, and usage saves
// run at shutdown.
const LOCKED_RENAME_RETRIES = 20;
const LOCKED_RENAME_RETRY_DELAY = "100 millis";
const CHUNK_WRITE_LENGTH = 1 << 20;

/** Retries a rename onto a new name while a Windows open-file lock blocks it. */
export const retryWhileWindowsLocked = <A, R>(
  platform: NodeJS.Platform,
  rename: Effect.Effect<A, PlatformError.PlatformError, R>,
) =>
  rename.pipe(
    Effect.retry({
      times: LOCKED_RENAME_RETRIES,
      schedule: Schedule.spaced(LOCKED_RENAME_RETRY_DELAY),
      while: (error) => platform === "win32" && isWindowsRenameLock(error),
    }),
  );

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string, preserveMode: boolean) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & (preserveMode ? 0o7777 : 0o777)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

const isUnsupportedSync = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EINVAL" || code === "ENOTSUP" || code === "ENOSYS";
};

// A volume without hard links, such as exFAT, answers EPERM on Linux and EISDIR on Windows.
const isUnsupportedLink = (platform: NodeJS.Platform) => (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "EINVAL" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "ENOSYS" ||
    code === "EXDEV" ||
    (platform === "linux" && code === "EPERM") ||
    (platform === "win32" && code === "EISDIR")
  );
};

// Conservatively normalize and fold lock keys so equivalent spellings on case- or
// normalization-insensitive volumes serialize; over-serializing distinct spellings is harmless.
const foldLockPath = (value: string) => value.normalize("NFD").toUpperCase().toLowerCase();

// Runs inside the caller's span, once per checked rewrite.
const canonicalLockKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
) {
  const targetDirectory = path.dirname(targetPath);
  const canonicalDir = yield* realPath(targetDirectory).pipe(
    Effect.catch(() => fs.realPath(targetDirectory)),
    Effect.orElseSucceed(() => targetDirectory),
  );
  return foldLockPath(path.normalize(path.join(canonicalDir, path.basename(targetPath))));
});

/** @internal Test seam fired synchronously right before a checked rewrite acquires its target lock. */
export class AtomicWriteLockObserver extends Context.Service<
  AtomicWriteLockObserver,
  (event: { readonly lockKey: string; readonly waiters: number }) => void
>()("@t3tools/shared/atomicWrite/AtomicWriteLockObserver") {}

// Serializes in-process checked rewrites targeting the same canonical file so validation and commit
// cannot interleave across fibers, including through symlinked parent directories.
const targetLocks = new Map<string, { readonly lock: Semaphore.Semaphore; waiters: number }>();

const withTargetLock = <A, E, R>(
  lockKey: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      let entry = targetLocks.get(lockKey);
      if (entry === undefined) {
        entry = { lock: Semaphore.makeUnsafe(1), waiters: 0 };
        targetLocks.set(lockKey, entry);
      }
      entry.waiters += 1;
      return entry;
    }),
    (entry) =>
      Effect.serviceOption(AtomicWriteLockObserver).pipe(
        Effect.tap((observer) =>
          Option.isSome(observer)
            ? Effect.sync(() => observer.value({ lockKey, waiters: entry.waiters }))
            : Effect.void,
        ),
        Effect.andThen(entry.lock.withPermits(1)(effect)),
      ),
    (entry) =>
      Effect.sync(() => {
        entry.waiters -= 1;
        if (entry.waiters === 0 && targetLocks.get(lockKey) === entry) {
          targetLocks.delete(lockKey);
        }
      }),
  );

/** What a caller read from a file it is going to rewrite. */
export interface SeenFile {
  readonly linked: boolean;
  /** The file itself, or the one its link leads to. Nothing when a missing folder hides which. */
  readonly targetPath: string | undefined;
  /** Nothing when there is no file. */
  readonly contents: string | undefined;
}

/** A link that leads to no file. The folder with the file can be on its way back. */
export const isLinkTargetMissing = (seen: SeenFile) => seen.linked && seen.contents === undefined;

export class FileRewriteRefusedError extends Schema.TaggedError<FileRewriteRefusedError>()(
  "FileRewriteRefusedError",
  {
    filePath: Schema.String,
    targetPath: Schema.optional(Schema.String),
    reason: FileRewriteRefusalReason,
  },
) {
  override get message(): string {
    return formatFileRewriteRefusedMessage(this.filePath, this.reason, this.targetPath);
  }
}

/** Refuses a dangling link before an edit decides there is nothing to save. */
export const requireLinkTarget = (
  filePath: string,
  seen: SeenFile,
): Effect.Effect<SeenFile, FileRewriteRefusedError> =>
  isLinkTargetMissing(seen)
    ? Effect.fail(
        new FileRewriteRefusedError({
          filePath,
          targetPath: seen.targetPath,
          reason: "link-target-missing",
        }),
      )
    : Effect.succeed(seen);

const isRefusal = Schema.is(FileRewriteRefusedError);
const isFileChange = (error: unknown): boolean =>
  isRefusal(error)
    ? error.reason === "changed"
    : Predicate.hasProperty(error, "cause") && isFileChange(error.cause);

/**
 * Runs a whole read, edit and write again when the file changed in between, so the edit lands on the
 * new contents. The refusal can be the cause of the caller's own error.
 */
export const retryWhenFileChanged = <A, E, R>(rewrite: Effect.Effect<A, E, R>) =>
  Effect.retry(rewrite, { times: 5, while: isFileChange });

/** Reads a file together with what `writeFileStringAtomically` needs to rewrite only that file. */
export const readFileToRewrite = Effect.fn("atomicWrite.readFileToRewrite")(function* (
  filePath: string,
): Effect.fn.Return<SeenFile, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = yield* resolveSymlinkTarget(filePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );
  if (targetPath === undefined) return { linked: true, targetPath, contents: undefined };
  const contents = yield* fs
    .readFileString(targetPath)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  return { linked: targetPath !== path.resolve(filePath), targetPath, contents };
});

interface AtomicWrite {
  readonly filePath: string;
  readonly contents: string | Iterable<string>;
  readonly preserveMode?: boolean;
  /** Set on the new file before it replaces the target, so it is never readable more widely. */
  readonly mode?: number;
  /** Called synchronously once the target commit lands, before directory sync. */
  readonly onCommitted?: (info: { readonly stat: FileSystem.File.Info | undefined }) => void;
}

/** A file that CodeShip writes whole from its own state, so nobody else's edit can be in it. */
interface AtomicReplacement extends AtomicWrite {
  readonly replaces: "any";
}

/** A file that a person can edit, link or replace: only what the caller read is replaced. */
interface AtomicRewrite extends AtomicWrite {
  readonly replaces: SeenFile;
}

/**
 * Resolves symlink targets before renaming so writes preserve the link. Iterable contents stream in
 * bounded batches. A rewrite fails with `FileRewriteRefusedError` when the file is no longer the
 * one its caller read; read it again and apply the edit to that.
 */
export function writeFileStringAtomically(
  input: AtomicReplacement,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
export function writeFileStringAtomically(
  input: AtomicRewrite,
): Effect.Effect<
  void,
  PlatformError.PlatformError | FileRewriteRefusedError,
  FileSystem.FileSystem | Path.Path
>;
export function writeFileStringAtomically(input: AtomicReplacement | AtomicRewrite) {
  const seen = input.replaces === "any" ? undefined : input.replaces;
  const refused = (reason: FileRewriteRefusedError["reason"]) =>
    new FileRewriteRefusedError({
      filePath: input.filePath,
      targetPath: seen?.targetPath,
      reason,
    });
  return Effect.suspend(() => {
    let committed = false;
    const write = Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        if (seen !== undefined && isLinkTargetMissing(seen)) {
          return yield* refused("link-target-missing");
        }
        const targetPath = seen?.targetPath ?? (yield* resolveSymlinkTarget(input.filePath));
        const targetDirectory = path.dirname(targetPath);

        // A file that was read has a folder. If that is gone, another one can be on its way.
        if (seen?.contents === undefined) {
          yield* fs.makeDirectory(targetDirectory, { recursive: true });
        }
        // Cleanup failure must not fail a write that already landed.
        const tempDirectory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({
            directory: targetDirectory,
            prefix: "t3-write-",
          }),
          (directory) =>
            fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
        );
        const tempPath = path.join(tempDirectory, "contents.tmp");

        // One write-only handle: a reopen fails when the umask or the chmod drops access.
        // Without the sync, a crash soon after the rename can leave the target empty.
        // Closed before the rename, which Windows refuses for open files.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(tempPath, { flag: "w", mode: input.mode ?? 0o600 });
            const encoder = new TextEncoder();
            const contents = input.contents;
            if (typeof contents === "string") {
              yield* file.writeAll(encoder.encode(contents));
            } else {
              let batch: string[] = [];
              let batchLength = 0;
              for (const chunk of contents) {
                batch.push(chunk);
                batchLength += chunk.length;
                if (batchLength < CHUNK_WRITE_LENGTH) continue;
                yield* file.writeAll(encoder.encode(batch.join("")));
                batch = [];
                batchLength = 0;
              }
              if (batchLength > 0) yield* file.writeAll(encoder.encode(batch.join("")));
            }
            if (platform !== "win32") {
              yield* fs.chmod(
                tempPath,
                input.mode ?? (yield* replacedMode(fs, targetPath, input.preserveMode === true)),
              );
            }
            yield* file.sync;
          }),
        );
        const lockKey =
          seen === undefined ? undefined : yield* canonicalLockKey(fs, path, targetPath);
        const writtenStat =
          input.onCommitted === undefined
            ? Option.none<FileSystem.File.Info>()
            : yield* fs.stat(tempPath).pipe(Effect.option);
        const commitFile =
          seen !== undefined && seen.contents === undefined
            ? fs.link(tempPath, targetPath).pipe(
                Effect.catchIf(isUnsupportedLink(platform), () => fs.rename(tempPath, targetPath)),
                Effect.catchReason("PlatformError", "AlreadyExists", () =>
                  Effect.fail(refused("changed")),
                ),
              )
            : fs.rename(tempPath, targetPath);
        const markCommitted = Effect.sync(() => {
          committed = true;
          input.onCommitted?.({ stat: Option.getOrUndefined(writtenStat) });
        });
        // The OS finishes a started rename or link, so an interrupt waits for its answer and the note.
        const commit = Effect.uninterruptible(commitFile.pipe(Effect.andThen(markCommitted)));
        // `tempPath` lives in `targetDirectory`, so a swapped folder fails `rename` with ENOENT. `link`
        // refuses a file another program made since the read (EEXIST), except on volumes without hard
        // links. Neither `rename(2)` nor Windows MoveFileExW can compare and swap an external file swap
        // or symlink retargeting; `withTargetLock` serializes rewrites in this process only.
        const replace =
          seen === undefined || lockKey === undefined
            ? commit
            : withTargetLock(
                lockKey,
                readFileToRewrite(input.filePath).pipe(
                  Effect.filterOrFail(
                    (now) => now.targetPath === seen.targetPath && now.contents === seen.contents,
                    () => refused("changed"),
                  ),
                  Effect.andThen(commit),
                ),
              );
        if (platform !== "win32") {
          yield* replace;
          // Persists the rename. A directory without read access cannot be opened to sync, and
          // replacing in one needs only write and search access, so that save stands.
          return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
            Effect.flatMap((directory) => directory.sync),
            Effect.scoped,
            Effect.catchIf(
              (error) => error.reason._tag === "PermissionDenied" || isUnsupportedSync(error),
              (error) => Effect.logWarning(error),
            ),
          );
        }

        // Stop retrying if another save changes the target; read-only targets also return permanent EPERM.
        const targetVersion = fs.stat(targetPath).pipe(
          Effect.map((info) => ({
            id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
            readOnly: (info.mode & 0o200) === 0,
          })),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed({ id: "missing", readOnly: false }),
          ),
          Effect.option,
        );
        const before = yield* targetVersion;
        const isLocked = (error: PlatformError.PlatformError | FileRewriteRefusedError) =>
          error._tag === "PlatformError" && isWindowsRenameLock(error);
        const firstAttempt = yield* Effect.result(replace);
        if (Result.isSuccess(firstAttempt)) return;
        const lockError = firstAttempt.failure;
        if (!isLocked(lockError) || Option.isNone(before) || before.value.readOnly) {
          return yield* lockError;
        }
        for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
          yield* Effect.sleep(LOCKED_RENAME_RETRY_DELAY);
          if (seen === undefined) {
            const current = yield* targetVersion;
            if (Option.isNone(current) || current.value.id !== before.value.id) break;
          }
          const attempt = yield* Effect.result(replace);
          if (Result.isSuccess(attempt)) return;
          if (!isLocked(attempt.failure)) return yield* attempt.failure;
        }
        return yield* lockError;
      }),
    );
    return seen?.contents === undefined
      ? write
      : write.pipe(
          Effect.catchIf(
            (error) =>
              !committed && error._tag === "PlatformError" && error.reason._tag === "NotFound",
            () => Effect.fail(refused("changed")),
          ),
        );
  });
}
