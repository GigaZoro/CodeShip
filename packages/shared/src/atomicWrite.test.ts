import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  AtomicWriteLockObserver,
  FileRewriteRefusedError,
  isLinkTargetMissing,
  readFileToRewrite,
  requireLinkTarget,
  retryWhenFileChanged,
  writeFileStringAtomically,
} from "./atomicWrite.ts";
import * as HostProcess from "./HostProcess.ts";
import { resolveSymlinkTarget } from "./symlink.ts";
import { isWindowsHost } from "./testing/hostPlatform.ts";
import { linkDirectory, symlinksSupported } from "./testing/symlinks.ts";

const isFileRewriteRefused = Schema.is(FileRewriteRefusedError);

/** A linked file whose folder another one replaces, as a dotfiles checkout does. */
const makeLinkedFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
  const folder = path.join(root, "dotfiles");
  const incoming = path.join(root, "incoming");
  const previous = path.join(root, "previous");
  const link = path.join(root, "settings.json");
  yield* fs.makeDirectory(folder);
  yield* fs.makeDirectory(incoming);
  yield* fs.writeFileString(path.join(folder, "settings.json"), "read");
  yield* fs.writeFileString(path.join(incoming, "settings.json"), "incoming");
  yield* fs.symlink(path.join(folder, "settings.json"), link);
  return {
    folder,
    link,
    previousFile: path.join(previous, "settings.json"),
    replaceFolder: Effect.andThen(fs.rename(folder, previous), fs.rename(incoming, folder)),
  };
});

it.layer(NodeServices.layer)("writeFileStringAtomically", (it) => {
  it.effect.each(
    symlinksSupported && HostProcess.Platform.defaultValue() === "linux" ? [39, 40, 41] : [],
  )("matches native file access for a chain of %i symlinks", (hops) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const destination = path.join(root, "settings.json");
      const first = path.join(root, "link-0");
      yield* fs.writeFileString(destination, "before");
      for (let index = hops - 1; index >= 0; index--) {
        const target = index === hops - 1 ? "settings.json" : `link-${index + 1}`;
        yield* fs.symlink(target, path.join(root, `link-${index}`));
      }

      const read = yield* Effect.exit(fs.readFileString(first));
      const write = yield* Effect.exit(
        writeFileStringAtomically({ filePath: first, contents: "after", replaces: "any" }),
      );

      assert.strictEqual(Exit.isSuccess(read), hops <= 40);
      assert.strictEqual(Exit.isSuccess(write), Exit.isSuccess(read));
      assert.strictEqual(
        yield* fs.readFileString(destination),
        Exit.isSuccess(read) ? "after" : "before",
      );
      assert.strictEqual(yield* fs.readLink(first), "link-1");
    }),
  );

  it.effect("streams iterable contents across write batches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "cache.json");
      yield* fs.writeFileString(filePath, "a much longer previous document");
      const chunks = ["é".repeat(700_000), "🙂".repeat(400_000), "end"];

      yield* writeFileStringAtomically({ filePath, contents: chunks.values(), replaces: "any" });

      assert.strictEqual(yield* fs.readFileString(filePath), chunks.join(""));
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["cache.json"]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps a symlinked file linked and rewrites its destination",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const destination = path.join(root, "dotfiles", "settings.json");
        const link = path.join(root, "home", "settings.json");
        yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(destination, "before");
        yield* fs.symlink(destination, link);

        yield* writeFileStringAtomically({ filePath: link, contents: "after", replaces: "any" });

        assert.strictEqual(yield* fs.readLink(link), destination);
        assert.strictEqual(yield* fs.readFileString(destination), "after");
      }),
  );

  it.effect.each(HostProcess.Platform.defaultValue() === "linux" ? [255] : [])(
    "saves a file whose name is %i bytes long",
    (length) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, `${"s".repeat(length - 5)}.json`);

        yield* writeFileStringAtomically({ filePath, contents: "after", replaces: "any" });

        assert.strictEqual(yield* fs.readFileString(filePath), "after");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps a dangling symlink linked and creates its destination",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const destination = path.join(root, "dotfiles", "settings.json");
        const link = path.join(root, "home", "settings.json");
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.symlink(destination, link);

        yield* writeFileStringAtomically({ filePath: link, contents: "fresh", replaces: "any" });

        assert.strictEqual(yield* fs.readLink(link), destination);
        assert.strictEqual(yield* fs.readFileString(destination), "fresh");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "fails on a symlink cycle without replacing either link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const first = path.join(root, "first.json");
        const second = path.join(root, "second.json");
        yield* fs.symlink(second, first);
        yield* fs.symlink(first, second);

        const result = yield* Effect.exit(
          writeFileStringAtomically({ filePath: first, contents: "after", replaces: "any" }),
        );

        assert.isTrue(Exit.isFailure(result));
        assert.strictEqual(yield* fs.readLink(first), second);
        assert.strictEqual(yield* fs.readLink(second), first);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "resolves a relative link through a symlinked parent directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const destination = path.join(root, "dotfiles", "config", "settings.json");
        const linkedState = path.join(root, "dotfiles", "state");
        const home = path.join(root, "home");
        const link = path.join(home, "state", "settings.json");
        yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
        yield* fs.makeDirectory(linkedState, { recursive: true });
        yield* fs.makeDirectory(home, { recursive: true });
        yield* linkDirectory(linkedState, path.join(home, "state"));
        yield* fs.writeFileString(destination, "before");
        yield* fs.symlink("../config/settings.json", link);

        yield* writeFileStringAtomically({ filePath: link, contents: "after", replaces: "any" });

        // Windows reports a directory-relative link with backslashes.
        assert.strictEqual(
          (yield* fs.readLink(link)).replaceAll("\\", "/"),
          "../config/settings.json",
        );
        assert.strictEqual(yield* fs.readFileString(destination), "after");
      }),
  );

  it.effect.each(
    symlinksSupported
      ? [
          { name: "a folder link", alias: "anchor" },
          { name: "a folder link that itself does so", alias: "nested/../anchor" },
        ]
      : [],
  )("writes where the OS follows a link that leaves $name through `..`", ({ alias }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const link = path.join(root, "home", "settings.json");
      const aliasLink = path.join(root, "home", "alias");
      // POSIX leaves the folder the alias leads to; Windows drops the alias from the path first.
      const folders = ["home", "elsewhere", path.join("elsewhere", "deeper")];
      const fileIn = (folder: string) => path.join(root, folder, "active", "settings.json");
      for (const folder of folders) {
        yield* fs.makeDirectory(path.join(root, folder, "active"), { recursive: true });
        yield* fs.makeDirectory(path.join(root, folder, "anchor"), { recursive: true });
        yield* fs.writeFileString(fileIn(folder), folder);
      }
      yield* linkDirectory(
        path.join(root, "elsewhere", "deeper", "anchor"),
        path.join(root, "elsewhere", "nested"),
      );
      yield* fs.symlink(`${root}/elsewhere/${alias}`, aliasLink);
      yield* fs.symlink("alias/../active/settings.json", link);
      const target = yield* fs.readFileString(link);

      yield* writeFileStringAtomically({ filePath: link, contents: "after", replaces: "any" });

      assert.strictEqual(yield* fs.readFileString(link), "after");
      for (const folder of folders) {
        assert.strictEqual(
          yield* fs.readFileString(fileIn(folder)),
          folder === target ? "after" : folder,
        );
      }
      // The folder can be gone while another takes its place; the path must not change with it.
      yield* fs.remove(path.join(root, target, "active"), { recursive: true });
      assert.strictEqual(
        yield* resolveSymlinkTarget(link),
        path.join(yield* fs.realPath(path.join(root, target)), "active", "settings.json"),
      );
    }),
  );

  // Windows drops the missing folder from the path first and so finds the other file.
  it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
    "writes nowhere while the folder that a link leaves through `..` is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const link = path.join(root, "settings.json");
        const unrelated = path.join(root, "active", "settings.json");
        yield* fs.makeDirectory(path.dirname(unrelated));
        yield* fs.writeFileString(unrelated, "unrelated");
        yield* fs.symlink(path.join(root, "gone"), path.join(root, "alias"));
        yield* fs.symlink("alias/../active/settings.json", link);

        const seen = yield* readFileToRewrite(link);
        for (const save of [
          writeFileStringAtomically({ filePath: link, contents: "after", replaces: "any" }),
          writeFileStringAtomically({ filePath: link, contents: "after", replaces: seen }),
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(save)));
        }

        assert.strictEqual(yield* fs.readFileString(unrelated), "unrelated");
        assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), [
          "active",
          "alias",
          "settings.json",
        ]);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses to rewrite a file whose folder was replaced after it was read",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { link, previousFile, replaceFolder } = yield* makeLinkedFile;
        const seen = yield* readFileToRewrite(link);
        yield* replaceFolder;

        const refusal = yield* writeFileStringAtomically({
          filePath: link,
          contents: "edited",
          replaces: seen,
        }).pipe(Effect.flip);

        assert.instanceOf(refusal, FileRewriteRefusedError);
        assert.include(refusal.message, link);
        assert.strictEqual(yield* fs.readFileString(link), "incoming");
        assert.strictEqual(yield* fs.readFileString(previousFile), "read");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "applies the edit to a file whose folder is replaced right before the write",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { folder, link, previousFile, replaceFolder } = yield* makeLinkedFile;
        let replaced = false;
        const replacedBeforeRename = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              if (replaced) return fs.rename(from, to);
              replaced = true;
              return Effect.andThen(replaceFolder, fs.rename(from, to));
            }),
        });

        yield* readFileToRewrite(link).pipe(
          Effect.flatMap((seen) =>
            writeFileStringAtomically({
              filePath: link,
              contents: `${seen.contents} and edited`,
              replaces: seen,
            }),
          ),
          retryWhenFileChanged,
          Effect.provideService(FileSystem.FileSystem, replacedBeforeRename),
        );

        assert.strictEqual(yield* fs.readFileString(link), "incoming and edited");
        assert.strictEqual(yield* fs.readFileString(previousFile), "read");
        assert.deepStrictEqual(yield* fs.readDirectory(folder), ["settings.json"]);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "creates neither the file nor the folder that a link leads to",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { folder, link } = yield* makeLinkedFile;
        yield* fs.remove(folder, { recursive: true });
        const seen = yield* readFileToRewrite(link);

        const refusal = yield* writeFileStringAtomically({
          filePath: link,
          contents: "fresh",
          replaces: seen,
        }).pipe(Effect.flip);
        assert.instanceOf(refusal, FileRewriteRefusedError);
        assert.include(refusal.message, folder);
        assert.isFalse(yield* fs.exists(folder));
      }),
  );

  it.effect("refuses to create a file that appeared after the read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "state", "settings.json");
      const seen = yield* readFileToRewrite(filePath);
      yield* fs.makeDirectory(path.dirname(filePath));
      yield* fs.writeFileString(filePath, "appeared");

      const refusal = yield* writeFileStringAtomically({
        filePath,
        contents: "fresh",
        replaces: seen,
      }).pipe(Effect.flip);

      assert.instanceOf(refusal, FileRewriteRefusedError);
      assert.strictEqual(yield* fs.readFileString(filePath), "appeared");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "fails to read a link that leads in a circle instead of calling its file missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const link = path.join(root, "settings.json");
        yield* fs.symlink(link, path.join(root, "other.json"));
        yield* fs.symlink(path.join(root, "other.json"), link);

        assert.isTrue(Exit.isFailure(yield* Effect.exit(readFileToRewrite(link))));
      }),
  );

  it.effect.each(["any", "read"] as const)(
    "does not replace a newer save that landed while the lock was held (replaces: %s)",
    (replaces) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        yield* fs.writeFileString(filePath, "before");
        const firstAttempt = yield* Deferred.make<void>();
        let attempts = 0;
        const lockedOnce = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            Effect.suspend(() => {
              attempts += 1;
              return attempts === 1
                ? Deferred.succeed(firstAttempt, undefined).pipe(
                    Effect.andThen(Effect.fail(renameError("EBUSY", to))),
                  )
                : fs.rename(from, to);
            }),
        });

        const stale = yield* (
          replaces === "any"
            ? writeFileStringAtomically({ filePath, contents: "stale", replaces })
            : writeFileStringAtomically({
                filePath,
                contents: "stale",
                replaces: yield* readFileToRewrite(filePath),
              })
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, lockedOnce),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.exit,
          Effect.forkChild,
        );
        yield* Deferred.await(firstAttempt);
        yield* writeFileStringAtomically({ filePath, contents: "newer", replaces: "any" });

        yield* TestClock.adjust("100 millis");
        const outcome = yield* Fiber.join(stale);
        if (!Exit.isFailure(outcome)) {
          assert.fail("expected stale write to fail");
        }
        const error = Cause.squash(outcome.cause);
        if (replaces === "read") {
          if (!isFileRewriteRefused(error)) {
            assert.fail(`expected FileRewriteRefusedError, got ${String(error)}`);
          }
          assert.strictEqual(error.reason, "changed");
        } else {
          if (!PlatformError.isPlatformError(error)) {
            assert.fail(`expected PlatformError, got ${String(error)}`);
          }
          assert.strictEqual(
            (error.reason.cause as NodeJS.ErrnoException | undefined)?.code,
            "EBUSY",
          );
        }
        assert.strictEqual(yield* fs.readFileString(filePath), "newer");
        assert.deepStrictEqual(yield* fs.readDirectory(root), ["settings.json"]);
      }),
  );

  // Read-only and unreadable targets still save, since the mode lands after the temp file opens.
  it.effect.each(HostProcess.Platform.defaultValue() === "win32" ? [] : ["644", "444", "000"])(
    "keeps the %s permissions of the file it replaces",
    (octal) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        const mode = Number.parseInt(octal, 8);
        yield* fs.writeFileString(filePath, "before");
        yield* fs.chmod(filePath, mode);

        yield* writeFileStringAtomically({ filePath, contents: "after", replaces: "any" });

        assert.strictEqual((yield* fs.stat(filePath)).mode & 0o777, mode);
        yield* fs.chmod(filePath, 0o600);
        assert.strictEqual(yield* fs.readFileString(filePath), "after");
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "creates a new file readable only by its owner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");

        yield* writeFileStringAtomically({ filePath, contents: "fresh", replaces: "any" });

        assert.strictEqual(((yield* fs.stat(filePath)).mode & 0o777).toString(8), "600");
      }),
  );

  // Root ignores the missing read bit, so only a regular user sees the failure.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "saves when the umask removes owner read access",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        yield* fs.writeFileString(filePath, "before");
        yield* fs.chmod(filePath, 0o600);
        yield* Effect.acquireRelease(
          Effect.sync(() => process.umask(0o400)),
          (previous) => Effect.sync(() => process.umask(previous)),
        );

        yield* writeFileStringAtomically({ filePath, contents: "after", replaces: "any" });

        assert.strictEqual(yield* fs.readFileString(filePath), "after");
        assert.strictEqual((yield* fs.stat(filePath)).mode & 0o777, 0o600);
      }),
  );

  it.effect("syncs the contents before the rename and the directory after it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      const events: Array<string> = [];
      const recording = FileSystem.make({
        ...fs,
        open: (openedPath, options) =>
          fs.open(openedPath, options).pipe(
            // The real handle keeps its methods on its prototype, so it is extended, not spread.
            Effect.map((file): FileSystem.File =>
              Object.create(file, {
                sync: {
                  value: file.sync.pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        events.push(openedPath === root ? "sync directory" : "sync temp file");
                      }),
                    ),
                  ),
                },
              }),
            ),
          ),
        rename: (from, to) =>
          fs
            .rename(from, to)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  events.push(from === filePath ? "rename target" : "rename temp file"),
                ),
              ),
            ),
      });

      yield* writeFileStringAtomically({ filePath, contents: "after", replaces: "any" }).pipe(
        Effect.provideService(FileSystem.FileSystem, recording),
      );

      assert.strictEqual(yield* fs.readFileString(filePath), "after");
      // Windows cannot open a directory to sync it.
      assert.deepStrictEqual(
        events,
        HostProcess.Platform.defaultValue() === "win32"
          ? ["sync temp file", "rename temp file"]
          : ["sync temp file", "rename temp file", "sync directory"],
      );
    }),
  );

  // EIO means the rename may not survive a crash; ENOTSUP means directories cannot sync at all.
  it.effect.each(
    HostProcess.Platform.defaultValue() === "win32"
      ? []
      : [
          { code: "EIO", fails: true },
          { code: "ENOTSUP", fails: false },
        ],
  )("handles a directory sync failing with $code after the rename", ({ code, fails }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      const syncFailure = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "sync",
        pathOrDescriptor: root,
        cause: Object.assign(new Error(`${code}, fsync`), { code }),
      });
      const failingDirectorySync = FileSystem.make({
        ...fs,
        open: (openedPath, options) =>
          fs
            .open(openedPath, options)
            .pipe(
              Effect.map((file): FileSystem.File =>
                openedPath === root
                  ? Object.create(file, { sync: { value: Effect.fail(syncFailure) } })
                  : file,
              ),
            ),
      });

      const exit = yield* writeFileStringAtomically({
        filePath,
        contents: "after",
        replaces: "any",
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingDirectorySync), Effect.exit);

      assert.deepStrictEqual(exit, fails ? Exit.fail(syncFailure) : Exit.void);
      assert.strictEqual(yield* fs.readFileString(filePath), "after");
    }),
  );

  // Injected because root ignores a chmod that drops read access.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "saves when its directory cannot be opened for the sync",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        yield* fs.writeFileString(filePath, "before");
        const openFailure = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "open",
          pathOrDescriptor: root,
        });
        const unopenableDirectory = FileSystem.make({
          ...fs,
          open: (openedPath, options) =>
            openedPath === root ? Effect.fail(openFailure) : fs.open(openedPath, options),
        });

        const exit = yield* writeFileStringAtomically({
          filePath,
          contents: "after",
          replaces: "any",
        }).pipe(Effect.provideService(FileSystem.FileSystem, unopenableDirectory), Effect.exit);

        assert.deepStrictEqual(exit, Exit.void);
        assert.strictEqual(yield* fs.readFileString(filePath), "after");
      }),
  );

  it.effect("succeeds when the write lands but its temp directory cannot be removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      const removeAttempts: Array<string> = [];
      const unremovable = FileSystem.make({
        ...fs,
        remove: (removedPath) =>
          Effect.suspend(() => {
            removeAttempts.push(removedPath);
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
                pathOrDescriptor: removedPath,
              }),
            );
          }),
      });

      yield* writeFileStringAtomically({ filePath, contents: "after", replaces: "any" }).pipe(
        Effect.provideService(FileSystem.FileSystem, unremovable),
      );

      assert.strictEqual(yield* fs.readFileString(filePath), "after");
      assert.strictEqual(removeAttempts.length, 1);
      assert.deepStrictEqual(
        (yield* fs.readDirectory(root)).toSorted(),
        [path.basename(removeAttempts[0]!), "settings.json"].toSorted(),
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not turn a post-rename directory NotFound into a retryable file-change refusal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        yield* fs.writeFileString(filePath, "before");
        const dirMissing = PlatformError.systemError({
          _tag: "NotFound",
          module: "FileSystem",
          method: "open",
          pathOrDescriptor: root,
        });
        let attempts = 0;
        let committedCount = 0;
        const missingDirAfterRename = FileSystem.make({
          ...fs,
          open: (openedPath, options) =>
            openedPath === root ? Effect.fail(dirMissing) : fs.open(openedPath, options),
        });

        const failure = yield* Effect.suspend(() => {
          attempts += 1;
          return readFileToRewrite(filePath).pipe(
            Effect.flatMap((seen) =>
              writeFileStringAtomically({
                filePath,
                contents: "edited",
                replaces: seen,
                onCommitted: () => {
                  committedCount += 1;
                },
              }),
            ),
          );
        }).pipe(
          retryWhenFileChanged,
          Effect.provideService(FileSystem.FileSystem, missingDirAfterRename),
          Effect.flip,
        );

        assert.strictEqual(attempts, 1);
        assert.strictEqual(committedCount, 1);
        assert.isFalse(isFileRewriteRefused(failure));
        assert.strictEqual(yield* fs.readFileString(filePath), "edited");
      }),
  );

  it.effect("refuses to create a file that appears right before commit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "state", "settings.json");
      const seen = yield* readFileToRewrite(filePath);
      let injected = false;
      const appearBeforeCommit = Effect.suspend(() => {
        if (injected) return Effect.void;
        injected = true;
        return fs.writeFileString(filePath, "appeared-at-commit");
      });
      const racingFs = FileSystem.make({
        ...fs,
        link: (from, to) =>
          to === filePath
            ? Effect.andThen(appearBeforeCommit, fs.link(from, to))
            : fs.link(from, to),
        rename: (from, to) =>
          to === filePath
            ? Effect.andThen(appearBeforeCommit, fs.rename(from, to))
            : fs.rename(from, to),
      });

      const refusal = yield* writeFileStringAtomically({
        filePath,
        contents: "fresh",
        replaces: seen,
      }).pipe(Effect.provideService(FileSystem.FileSystem, racingFs), Effect.flip);

      assert.isTrue(isFileRewriteRefused(refusal));
      if (isFileRewriteRefused(refusal)) {
        assert.strictEqual(refusal.reason, "changed");
      }
      assert.strictEqual(yield* fs.readFileString(filePath), "appeared-at-commit");
    }),
  );

  it.effect.each(["new file", "read file", "own file"] as const)(
    "an interrupt while the commit is in flight still reports the commit (%s)",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        if (kind !== "new file") yield* fs.writeFileString(filePath, "before");
        const seen = yield* readFileToRewrite(filePath);
        const landed = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        // The OS finishes a rename or link that has started, whoever stops waiting for its answer.
        const inFlight = (commit: Effect.Effect<void, PlatformError.PlatformError>) =>
          Effect.uninterruptible(commit).pipe(
            Effect.andThen(Deferred.succeed(landed, undefined)),
            Effect.andThen(Deferred.await(answer)),
          );
        const slowFs = FileSystem.make({
          ...fs,
          link: (from, to) => inFlight(fs.link(from, to)),
          rename: (from, to) => inFlight(fs.rename(from, to)),
        });
        let committedCount = 0;
        const onCommitted = () => {
          committedCount += 1;
        };
        const save =
          kind === "own file"
            ? writeFileStringAtomically({
                filePath,
                contents: "after",
                replaces: "any",
                onCommitted,
              })
            : writeFileStringAtomically({
                filePath,
                contents: "after",
                replaces: seen,
                onCommitted,
              });
        const saving = yield* save.pipe(
          Effect.provideService(FileSystem.FileSystem, slowFs),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(landed);
        const interrupting = yield* Fiber.interrupt(saving).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(interrupting);

        assert.strictEqual(yield* fs.readFileString(filePath), "after");
        assert.strictEqual(committedCount, 1);
      }),
  );

  // Each OS has its own answer for a volume without hard links; elsewhere the same code means a refusal.
  it.effect.each(
    [
      { platform: "linux" as const, code: "EPERM", saves: true },
      { platform: "win32" as const, code: "EISDIR", saves: true },
      { platform: "darwin" as const, code: "ENOTSUP", saves: true },
      { platform: "darwin" as const, code: "EPERM", saves: false },
    ].filter(({ platform }) => !isWindowsHost || platform === "win32"),
  )(
    "creates a file where $platform answers $code to a hard link: $saves",
    ({ platform, code, saves }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const filePath = path.join(root, "settings.json");
        const linkFailure = PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "link",
          pathOrDescriptor: filePath,
          cause: Object.assign(new Error(`${code}, link`), { code }),
        });
        const exit = yield* writeFileStringAtomically({
          filePath,
          contents: "created",
          replaces: yield* readFileToRewrite(filePath),
        }).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.make({ ...fs, link: () => Effect.fail(linkFailure) }),
          ),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.exit,
        );

        assert.deepStrictEqual(exit, saves ? Exit.void : Exit.fail(linkFailure));
        assert.strictEqual(yield* fs.exists(filePath), saves);
        if (saves) assert.strictEqual(yield* fs.readFileString(filePath), "created");
      }),
  );

  it.effect("serializes concurrent in-process rewrites on the same target file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
      const filePath = path.join(root, "settings.json");
      yield* fs.writeFileString(filePath, "initial");
      const seen = yield* readFileToRewrite(filePath);
      const firstValidated = yield* Deferred.make<void>();
      const firstAtLock = yield* Deferred.make<{
        readonly lockKey: string;
        readonly waiters: number;
      }>();
      const secondAtLock = yield* Deferred.make<{
        readonly lockKey: string;
        readonly waiters: number;
      }>();
      const releaseFirst = yield* Deferred.make<void>();
      let validationReads = 0;
      let lockAttempts = 0;
      let firstReleased = false;
      let secondEnteredWhileFirstHeld = false;
      const observeLock = (event: { readonly lockKey: string; readonly waiters: number }) => {
        lockAttempts += 1;
        if (lockAttempts === 1) {
          Deferred.doneUnsafe(firstAtLock, Exit.succeed(event));
        } else if (lockAttempts === 2) {
          Deferred.doneUnsafe(secondAtLock, Exit.succeed(event));
        }
      };
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        readLink: (target) =>
          Effect.suspend(() => {
            if (target === seen.targetPath && validationReads >= 1 && !firstReleased) {
              secondEnteredWhileFirstHeld = true;
            }
            return fs.readLink(target);
          }),
        readFileString: (target, encoding) =>
          fs.readFileString(target, encoding).pipe(
            Effect.tap(() =>
              target === seen.targetPath
                ? Effect.suspend(() => {
                    validationReads += 1;
                    if (validationReads === 1) {
                      return Deferred.succeed(firstValidated, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirst)),
                      );
                    }
                    return Effect.void;
                  })
                : Effect.void,
            ),
          ),
      });

      const first = yield* writeFileStringAtomically({
        filePath,
        contents: "from-first",
        replaces: seen,
        onCommitted: () => {},
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, racingFs),
        Effect.provideService(AtomicWriteLockObserver, observeLock),
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      const firstLock = yield* Deferred.await(firstAtLock);
      yield* Deferred.await(firstValidated);
      const second = yield* writeFileStringAtomically({
        filePath,
        contents: "from-second",
        replaces: seen,
        onCommitted: () => {},
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, racingFs),
        Effect.provideService(AtomicWriteLockObserver, observeLock),
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
      const secondLock = yield* Deferred.await(secondAtLock);
      assert.strictEqual(secondLock.lockKey, firstLock.lockKey);
      assert.strictEqual(secondLock.waiters, 2);
      yield* Effect.yieldNow;
      assert.isFalse(secondEnteredWhileFirstHeld);
      firstReleased = true;
      yield* Deferred.succeed(releaseFirst, undefined);

      const firstExit = yield* Fiber.join(first);
      const secondExit = yield* Fiber.join(second);
      assert.isTrue(Exit.isSuccess(firstExit));
      assert.isTrue(Exit.isFailure(secondExit));
      if (Exit.isFailure(secondExit)) {
        const error = Cause.squash(secondExit.cause);
        assert.isTrue(isFileRewriteRefused(error));
        if (isFileRewriteRefused(error)) {
          assert.strictEqual(error.reason, "changed");
        }
      }
      assert.strictEqual(yield* fs.readFileString(filePath), "from-first");
    }),
  );

  it.effect(
    "serializes concurrent in-process rewrites across directory-linked and canonical parent paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const realDir = path.join(root, "real");
        const aliasDir = path.join(root, "alias");
        yield* fs.makeDirectory(realDir, { recursive: true });
        yield* linkDirectory(realDir, aliasDir);
        const realFile = path.join(realDir, "settings.json");
        const aliasFile = path.join(aliasDir, "settings.json");
        yield* fs.writeFileString(realFile, "initial");
        const seenAlias = yield* readFileToRewrite(aliasFile);
        const seenReal = yield* readFileToRewrite(realFile);
        const firstValidated = yield* Deferred.make<void>();
        const firstAtLock = yield* Deferred.make<{
          readonly lockKey: string;
          readonly waiters: number;
        }>();
        const secondAtLock = yield* Deferred.make<{
          readonly lockKey: string;
          readonly waiters: number;
        }>();
        const releaseFirst = yield* Deferred.make<void>();
        let lockAttempts = 0;
        let firstReleased = false;
        let secondEnteredWhileFirstHeld = false;
        const observeLock = (event: { readonly lockKey: string; readonly waiters: number }) => {
          lockAttempts += 1;
          if (lockAttempts === 1) {
            Deferred.doneUnsafe(firstAtLock, Exit.succeed(event));
          } else if (lockAttempts === 2) {
            Deferred.doneUnsafe(secondAtLock, Exit.succeed(event));
          }
        };
        const racingFs = FileSystem.FileSystem.of({
          ...fs,
          readLink: (target) =>
            Effect.suspend(() => {
              if (target === seenReal.targetPath && !firstReleased) {
                secondEnteredWhileFirstHeld = true;
              }
              return fs.readLink(target);
            }),
          readFileString: (target, encoding) =>
            fs
              .readFileString(target, encoding)
              .pipe(
                Effect.tap(() =>
                  target === seenAlias.targetPath
                    ? Deferred.succeed(firstValidated, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirst)),
                      )
                    : Effect.void,
                ),
              ),
        });

        const first = yield* writeFileStringAtomically({
          filePath: aliasFile,
          contents: "from-first",
          replaces: seenAlias,
          onCommitted: () => {},
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
          Effect.provideService(AtomicWriteLockObserver, observeLock),
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        const firstLock = yield* Deferred.await(firstAtLock);
        yield* Deferred.await(firstValidated);
        const second = yield* writeFileStringAtomically({
          filePath: realFile,
          contents: "from-second",
          replaces: seenReal,
          onCommitted: () => {},
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
          Effect.provideService(AtomicWriteLockObserver, observeLock),
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        const secondLock = yield* Deferred.await(secondAtLock);
        assert.strictEqual(secondLock.lockKey, firstLock.lockKey);
        assert.strictEqual(secondLock.waiters, 2);
        yield* Effect.yieldNow;
        assert.isFalse(secondEnteredWhileFirstHeld);
        firstReleased = true;
        yield* Deferred.succeed(releaseFirst, undefined);

        const firstExit = yield* Fiber.join(first);
        const secondExit = yield* Fiber.join(second);
        assert.isTrue(Exit.isSuccess(firstExit));
        assert.isTrue(Exit.isFailure(secondExit));
        if (Exit.isFailure(secondExit)) {
          const error = Cause.squash(secondExit.cause);
          assert.isTrue(isFileRewriteRefused(error));
          if (isFileRewriteRefused(error)) {
            assert.strictEqual(error.reason, "changed");
          }
        }
        assert.strictEqual(yield* fs.readFileString(realFile), "from-first");
      }),
  );

  it.effect.each([
    { label: "upper and lower case", realName: "settings.json", aliasName: "Settings.json" },
    { label: "NFC and NFD", realName: "cafe\u0301.json", aliasName: "caf\u00e9.json" },
  ])(
    "serializes concurrent in-process rewrites across equivalent filename spellings ($label)",
    ({ realName, aliasName }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atomic-write-" });
        const realDir = path.join(root, "real");
        const aliasDir = path.join(root, "alias");
        yield* fs.makeDirectory(realDir, { recursive: true });
        yield* linkDirectory(realDir, aliasDir);
        const realFile = path.join(realDir, realName);
        const aliasFile = path.join(aliasDir, aliasName);
        const aliasBackingFile = path.join(aliasDir, realName);
        yield* fs.writeFileString(realFile, "initial");
        const mapEquivalentPath = (target: string) =>
          target === aliasFile ? aliasBackingFile : target;

        const firstValidated = yield* Deferred.make<void>();
        const firstAtLock = yield* Deferred.make<{
          readonly lockKey: string;
          readonly waiters: number;
        }>();
        const secondAtLock = yield* Deferred.make<{
          readonly lockKey: string;
          readonly waiters: number;
        }>();
        const releaseFirst = yield* Deferred.make<void>();
        let lockAttempts = 0;
        let firstReleased = false;
        let secondEnteredWhileFirstHeld = false;
        const observeLock = (event: { readonly lockKey: string; readonly waiters: number }) => {
          lockAttempts += 1;
          if (lockAttempts === 1) {
            Deferred.doneUnsafe(firstAtLock, Exit.succeed(event));
          } else if (lockAttempts === 2) {
            Deferred.doneUnsafe(secondAtLock, Exit.succeed(event));
          }
        };
        const equivalentFs = FileSystem.FileSystem.of({
          ...fs,
          stat: (target) => fs.stat(mapEquivalentPath(target)),
          readLink: (target) => fs.readLink(mapEquivalentPath(target)),
          readFileString: (target, encoding) =>
            fs.readFileString(mapEquivalentPath(target), encoding),
          rename: (oldPath, newPath) => fs.rename(oldPath, mapEquivalentPath(newPath)),
          link: (fromPath, toPath) => fs.link(fromPath, mapEquivalentPath(toPath)),
        });

        const seenAlias = yield* readFileToRewrite(aliasFile).pipe(
          Effect.provideService(FileSystem.FileSystem, equivalentFs),
        );
        const seenReal = yield* readFileToRewrite(realFile).pipe(
          Effect.provideService(FileSystem.FileSystem, equivalentFs),
        );

        const racingFs = FileSystem.FileSystem.of({
          ...equivalentFs,
          readLink: (target) =>
            Effect.suspend(() => {
              if (target === seenReal.targetPath && !firstReleased) {
                secondEnteredWhileFirstHeld = true;
              }
              return equivalentFs.readLink(target);
            }),
          readFileString: (target, encoding) =>
            equivalentFs
              .readFileString(target, encoding)
              .pipe(
                Effect.tap(() =>
                  target === seenAlias.targetPath
                    ? Deferred.succeed(firstValidated, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirst)),
                      )
                    : Effect.void,
                ),
              ),
        });

        const first = yield* writeFileStringAtomically({
          filePath: aliasFile,
          contents: "from-first",
          replaces: seenAlias,
          onCommitted: () => {},
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
          Effect.provideService(AtomicWriteLockObserver, observeLock),
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        const firstLock = yield* Deferred.await(firstAtLock);
        yield* Deferred.await(firstValidated);
        const second = yield* writeFileStringAtomically({
          filePath: realFile,
          contents: "from-second",
          replaces: seenReal,
          onCommitted: () => {},
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
          Effect.provideService(AtomicWriteLockObserver, observeLock),
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        );
        const secondLock = yield* Deferred.await(secondAtLock);
        assert.strictEqual(secondLock.lockKey, firstLock.lockKey);
        assert.strictEqual(secondLock.waiters, 2);
        yield* Effect.yieldNow;
        assert.isFalse(secondEnteredWhileFirstHeld);
        firstReleased = true;
        yield* Deferred.succeed(releaseFirst, undefined);

        const firstExit = yield* Fiber.join(first);
        const secondExit = yield* Fiber.join(second);
        assert.isTrue(Exit.isSuccess(firstExit));
        assert.isTrue(Exit.isFailure(secondExit));
        if (Exit.isFailure(secondExit)) {
          const error = Cause.squash(secondExit.cause);
          assert.isTrue(isFileRewriteRefused(error));
          if (isFileRewriteRefused(error)) {
            assert.strictEqual(error.reason, "changed");
          }
        }
        assert.strictEqual(yield* fs.readFileString(realFile), "from-first");
      }),
  );

  it.effect("requireLinkTarget refuses dangling links and passes regular or intact reads", () =>
    Effect.gen(function* () {
      const dangling = { linked: true, targetPath: "/missing/settings.json", contents: undefined };
      const absentRegular = {
        linked: false,
        targetPath: "/dir/settings.json",
        contents: undefined,
      };
      const intactLink = { linked: true, targetPath: "/real/settings.json", contents: "{}" };

      assert.isTrue(isLinkTargetMissing(dangling));
      assert.isFalse(isLinkTargetMissing(absentRegular));
      assert.isFalse(isLinkTargetMissing(intactLink));

      assert.deepStrictEqual(
        yield* requireLinkTarget("/dir/settings.json", absentRegular),
        absentRegular,
      );
      assert.deepStrictEqual(
        yield* requireLinkTarget("/link/settings.json", intactLink),
        intactLink,
      );

      const error = yield* requireLinkTarget("/link/settings.json", dangling).pipe(Effect.flip);
      assert.isTrue(isFileRewriteRefused(error));
      assert.strictEqual(error.reason, "link-target-missing");
      assert.strictEqual(error.targetPath, "/missing/settings.json");
    }),
  );
});

const renameError = (code: string, path: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "rename",
    pathOrDescriptor: path,
    cause: Object.assign(new Error(`${code}, rename`), { code }),
  });

it.effect("surfaces an unreadable link instead of writing over it", () =>
  Effect.gen(function* () {
    const readLinkFailure = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "readLink",
      pathOrDescriptor: "/home/settings.json",
    });

    const failure = yield* writeFileStringAtomically({
      filePath: "/home/settings.json",
      contents: "after",
      replaces: "any",
    }).pipe(Effect.flip);

    assert.deepStrictEqual(failure, readLinkFailure);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Path.layer,
        FileSystem.layerNoop({
          readLink: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "readLink",
                pathOrDescriptor: "/home/settings.json",
              }),
            ),
          rename: () => Effect.die("an unreadable link must not be replaced"),
        }),
      ),
    ),
  ),
);
