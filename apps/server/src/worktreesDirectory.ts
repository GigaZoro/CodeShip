import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { resolveWorkspacePath } from "./workspace/workspaceLease.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

/**
 * How long a disk check waits for Git to name a checkout's metadata folder before it measures the
 * checkout's own volume instead. Read when the service that runs the check is built. Live tests
 * over real Git lift it to `Duration.infinity`, so a stalled runner cannot change which volume
 * they measure.
 */
export const DiskMetadataTimeout = Context.Reference<Duration.Duration>(
  "t3/worktreesDirectory/DiskMetadataTimeout",
  { defaultValue: () => Duration.seconds(1) },
);

// A command's cwd can be several folders below a linked worktree's .git pointer.
export const makeGitDiskDirectoryReader = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const path = yield* Path.Path;
  const timeoutMs = Duration.toMillis(yield* DiskMetadataTimeout);
  return (cwd: string) =>
    processes
      .run({
        operation: "worktreesDirectory.gitCommonDir",
        command: "git",
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd,
        timeoutMs,
        concurrency: { key: "workspace-disk-metadata", limit: 2 },
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.flatMap(({ exitCode, stdout, stderr, stdoutTruncated, stdoutInvalidUtf8 }) => {
          const directory = stdout.replace(/\r?\n$/, "");
          if (
            exitCode === 0 &&
            !stdoutTruncated &&
            !stdoutInvalidUtf8 &&
            path.isAbsolute(directory)
          ) {
            return Effect.succeed(path.normalize(directory));
          }
          if (exitCode !== 0 && VcsProcess.isNonRepositoryGitStderr(stderr))
            return Effect.succeed(cwd);
          return Effect.logWarning("Could not locate Git metadata", { exitCode }).pipe(
            Effect.as(cwd),
          );
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not locate Git metadata", { reason: cause._tag }).pipe(
            Effect.as(cwd),
          ),
        ),
      );
});

export const makeDiskMetadataDirectories = (locate: (root: string) => Effect.Effect<string>) =>
  Effect.map(
    DiskMetadataTimeout,
    (timeout) => (roots: ReadonlyArray<string>) =>
      Effect.forEach(
        new Set(roots),
        (root) =>
          // Process cleanup can wait on an unresponsive mount. Stop waiting for the result
          // at the deadline, but leave the process permit with the probe through cleanup.
          Effect.acquireUseRelease(
            Effect.forkDetach(locate(root), { uninterruptible: false }),
            Fiber.join,
            (probe, exit) =>
              Exit.isFailure(exit)
                ? Effect.asVoid(Effect.forkDetach(Fiber.interrupt(probe)))
                : Effect.void,
          ).pipe(
            Effect.timeout(timeout),
            Effect.catch(() =>
              Effect.logWarning("Timed out locating Git metadata").pipe(Effect.as(root)),
            ),
          ),
        { concurrency: 2 },
      ),
  );

export const makeWorktreesDirectoryReader = Effect.gen(function* () {
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  return settings.getSettings.pipe(
    Effect.map(({ worktreesDirectory }) =>
      resolveWorktreesDirectory(worktreesDirectory, worktreesDir, path, home),
    ),
    Effect.tapError((cause) =>
      Effect.logWarning("Could not read the worktree location", { cause }),
    ),
    Effect.orElseSucceed(() => worktreesDir),
  );
});

export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const directories = new Set([defaultDir]);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, defaultDir, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}

// Client paths/branches are untrusted; recreate only real paths matching managed-folder/repo/branch.
export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  // Match Git's symlink-following location: nearest real ancestor plus missing path components.
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  const location =
    path.sep === "\\" && (yield* HostProcess.isWindows)
      ? (target: string) => resolveWorkspacePath(target).pipe(Effect.orElseSucceed(() => null))
      : realLocation;
  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (worktreePath: string) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      })),
    );
    const roots = yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      location,
    );
    const candidate = yield* location(worktreePath);
    if (candidate === null) return false;
    return roots.some((root) => {
      if (root === null || isFilesystemRoot(root, path)) return false;
      const relative = path.relative(root, candidate);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
  });
});
