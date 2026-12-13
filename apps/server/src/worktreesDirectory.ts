import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";

import { resolveWorkspacePath } from "./workspace/workspaceLease.ts";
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

/** The folders the storage sweep removes checkouts from. */
export const sweptWorktreesDirectories = Effect.fnUntraced(function* (
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  config: { readonly baseDir: string; readonly worktreesDir: string },
) {
  const path = yield* Path.Path;
  // A git worktree's dev home is seeded from real data, so its threads and any
  // copied settings can point at the developer's real worktrees.
  if ((yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir))
    return [config.worktreesDir];
  return managedWorktreesDirectories(
    settings,
    config.worktreesDir,
    path,
    yield* HostProcess.HomeDirectory,
  );
});

// Client paths/branches are untrusted; recreate only real paths matching managed-folder/repo/branch.
export const makeIsManagedWorktreePathIn = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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
  return Effect.fn("worktreesDirectory.isManagedWorktreePathIn")(function* (
    worktreePath: string,
    directories: ReadonlyArray<string>,
  ) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const roots = yield* Effect.forEach(directories, location);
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

export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isManagedWorktreePathIn = yield* makeIsManagedWorktreePathIn;
  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (worktreePath: string) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      })),
    );
    return yield* isManagedWorktreePathIn(
      worktreePath,
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
    );
  });
});
