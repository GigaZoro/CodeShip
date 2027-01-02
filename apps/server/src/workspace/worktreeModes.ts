import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { inspectPosixMetadata } from "../../../../scripts/lib/posix-worktree-metadata.ts";
import { temporaryTree } from "../process/removeTree.ts";

const trackedFile = Schema.Struct({
  path: Schema.NonEmptyString.check(
    Schema.makeFilter(
      (name) =>
        !name.includes("\0") &&
        !name.includes("\uFFFD") &&
        name
          .split("/")
          .every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"),
    ),
  ),
  blob: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)),
  mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
  uid: Schema.Int,
  gid: Schema.Int,
  source: Schema.String.check(Schema.isPattern(/^[1-9]\d*\/\d+$/)),
});
export const trackedFiles = Schema.Array(trackedFile).check(
  Schema.makeFilter((files) => new Set(files.map((file) => file.path)).size === files.length),
);
export type TrackedFiles = typeof trackedFiles.Type;

export const modeError = (cwd: string, detail: string, cause?: unknown) =>
  new GitCommandError({
    operation: "WorktreeRelease.trackedModes",
    command: "release-worktree",
    cwd,
    detail: `Cannot preserve tracked POSIX metadata. ${detail}`,
    ...(cause === undefined ? {} : { cause }),
  });

export const inspectTrackedModes = Effect.fn("WorktreeRelease.inspectTrackedModes")(function* (
  cwd: string,
  tracked: string,
  captureModes: true | "all" = true,
  options: {
    readonly serverUmask?: number | undefined;
    readonly backups?: string | undefined;
  } = {},
) {
  const report = yield* Effect.tryPromise({
    try: (signal) => inspectPosixMetadata(cwd, { tracked, captureModes, ...options }, signal),
    catch: (cause) =>
      modeError(cwd, cause instanceof Error ? cause.message : "Inspection failed.", cause),
  });
  return yield* Schema.decodeEffect(Schema.fromJsonString(trackedFiles))(report).pipe(
    Effect.mapError((cause) => modeError(cwd, "Incomplete permission report.", cause)),
  );
});

const modeRows = Effect.fnUntraced(function* (cwd: string, files: TrackedFiles, index: string) {
  const rows = new Set(index.split("\0"));
  const selected: string[] = [];
  for (const file of files) {
    const mode = file.mode & 0o100 ? "100755" : "100644";
    const row = `H ${mode} ${file.blob} 0\t${file.path}`;
    if (!rows.has(row)) return yield* modeError(cwd, "The tracked path or Git object changed.");
    selected.push(row);
  }
  return selected.join("\0") + "\0";
});

export const verifyRestoredModes = Effect.fn("WorktreeRelease.verifyRestoredModes")(function* (
  cwd: string,
  files: TrackedFiles,
  index: string,
) {
  const selected = yield* modeRows(cwd, files, index);
  const restored = yield* inspectTrackedModes(cwd, selected, "all");
  if (
    restored.length !== files.length ||
    files.some((file, i) => {
      const actual = restored[i]!;
      return (
        file.path !== actual.path ||
        file.blob !== actual.blob ||
        file.mode !== actual.mode ||
        file.uid !== actual.uid ||
        file.gid !== actual.gid
      );
    })
  )
    return yield* modeError(cwd, "Restored permissions differ from the release.");
});

// Use the very same Git conversion, exclusive creation and readback in the trial and on resume.
// Only the trial's private destination is disposable. A pre-existing checkout file is never replaced.
export const reproduceTrackedModes = Effect.fn("WorktreeRelease.reproduceTrackedModes")(function* <
  R,
>(
  cwd: string,
  files: TrackedFiles,
  index: string,
  checkout: (args: string[], stdin: string) => Effect.Effect<string, GitCommandError, R>,
  trial: boolean,
  serverUmask?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* modeRows(cwd, files, index);
  const temporary = () =>
    temporaryTree(
      fs,
      { directory: path.dirname(cwd), prefix: ".t3-restore-" },
      { queue: "foreground" },
    );
  const stage = yield* temporary();
  const destination = trial ? yield* temporary() : cwd;
  yield* checkout(
    ["checkout-index", "-z", "--stdin", "--prefix=" + stage + "/"],
    files.map((file) => file.path + "\0").join(""),
  );
  yield* Effect.tryPromise({
    try: (signal) =>
      inspectPosixMetadata(stage, { modeFiles: files, destination, serverUmask }, signal),
    catch: (cause) =>
      modeError(cwd, cause instanceof Error ? cause.message : "Restoration failed.", cause),
  });
}, Effect.scoped);
