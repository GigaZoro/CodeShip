// @effect-diagnostics nodeBuiltinImport:off - Node's recursive rm retries transient Windows file locks on the real clock.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

/** Removes a test fixture after its resource scope has released open handles. */
export const removeFixtureDirectory = (directory: string, options?: { readonly force?: boolean }) =>
  Effect.promise(() =>
    NodeFSP.rm(directory, {
      recursive: true,
      force: options?.force ?? false,
      maxRetries: 5,
      retryDelay: 100,
    }),
  );

export const makeFixtureDirectory = (
  options?: Parameters<FileSystem.FileSystem["makeTempDirectory"]>[0],
) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.acquireRelease(fs.makeTempDirectory(options), (directory) =>
      removeFixtureDirectory(directory, { force: true }),
    ),
  );
