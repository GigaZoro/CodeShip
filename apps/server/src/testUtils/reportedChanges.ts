import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/**
 * Watches that report what the test tells them instead of what the OS does, which on a busy
 * machine is late or nothing. A change goes to the watches open on the directory that holds it and
 * to no other: a watch left on a replaced directory stays silent, as the OS leaves it.
 */
export const makeReportedChanges = () => {
  const watches = new Set<{
    readonly directory: bigint | undefined;
    readonly events: Queue.Enqueue<FileSystem.WatchEvent>;
  }>();
  const watch =
    (fs: FileSystem.FileSystem): FileSystem.FileSystem["watch"] =>
    (directory, options) =>
      Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((events) =>
        Effect.acquireRelease(
          Effect.map(fs.stat(directory), ({ ino }) => {
            const opened = { directory: ino.valueOrUndefined, events };
            watches.add(opened);
            options?.onReady?.();
            return opened;
          }),
          (opened) => Effect.sync(() => watches.delete(opened)),
        ),
      );
  return {
    watch,
    wrapFileSystem: (fs: FileSystem.FileSystem) =>
      FileSystem.FileSystem.of({ ...fs, watch: watch(fs) }),
    /** Reports a change the test has made to a file or directory. */
    report: Effect.fnUntraced(function* (entry: string) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { ino } = yield* fs.stat(path.dirname(entry));
      for (const { directory, events } of watches) {
        if (directory === ino.valueOrUndefined) {
          Queue.offerUnsafe(events, { _tag: "Update", path: path.basename(entry) });
        }
      }
    }),
  };
};
