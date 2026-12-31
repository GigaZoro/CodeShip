// @effect-diagnostics nodeBuiltinImport:off -- replaces Node's own file watch.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

const open = new Map<SilentWatcher, string>();
let closed: Array<string> = [];

/** The paths watched since the last call, those of watches opened before it included. */
export const takeSilentWatches = () => {
  const taken = [...closed, ...open.values()];
  closed = [];
  return taken;
};

class SilentWatcher extends NodeEvents.EventEmitter {
  constructor(path: string) {
    super();
    open.set(this, path);
  }

  close() {
    const path = open.get(this);
    if (path === undefined) return;
    open.delete(this);
    closed.push(path);
    process.nextTick(() => this.emit("close"));
  }

  ref() {
    return this;
  }

  unref() {
    return this;
  }
}

/**
 * Makes every `node:fs` and `node:fs/promises` watch of this process open and report nothing. The OS
 * promises no time for a report, and macOS never reports a change made before its stream has started,
 * so a test that waits for one hangs on a busy machine. This way it hangs on its author's machine too.
 */
export const silenceFileWatches = () => {
  const watch = (path: NodeFS.PathLike) => {
    // The real one refuses a missing path here too.
    NodeFS.statSync(path);
    return new SilentWatcher(String(path));
  };
  async function* watchPromised(
    path: NodeFS.PathLike,
    options?: { readonly signal?: AbortSignal },
  ) {
    const watcher = watch(path);
    try {
      await NodeEvents.EventEmitter.once(watcher, "close", { signal: options?.signal });
    } finally {
      watcher.close();
    }
  }
  // An import is read-only; the module object behind it is not.
  Object.assign(process.getBuiltinModule("node:fs"), { watch });
  Object.assign(process.getBuiltinModule("node:fs/promises"), { watch: watchPromised });
  NodeModule.syncBuiltinESMExports();
};

/** Two devices can give the same inode, and a directory without one would match every other. */
const directoryIdentity = (fs: FileSystem.FileSystem, directory: string) =>
  Effect.flatMap(fs.stat(directory), ({ dev, ino }) =>
    Option.match(ino, {
      onNone: () => Effect.die(new Error(`The file system gives no inode for ${directory}.`)),
      onSome: (inode) => Effect.succeed(`${dev}:${inode}`),
    }),
  );

/**
 * A `FileSystem` whose watches report what `save` writes and `rename` moves, and only that: a watch
 * hears of changes in the directory it was opened on, so one left on a replaced directory stays
 * silent, as the OS leaves it.
 */
export const makeReportedChanges = () => {
  const watches = new Set<{
    readonly directory: string;
    readonly events: Queue.Enqueue<FileSystem.WatchEvent>;
  }>();
  const watch =
    (fs: FileSystem.FileSystem): FileSystem.FileSystem["watch"] =>
    (directory, options) =>
      Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((events) =>
        Effect.acquireRelease(
          Effect.map(directoryIdentity(fs, directory), (identity) => {
            const watching = { directory: identity, events };
            watches.add(watching);
            return watching;
          }),
          (watching) => Effect.sync(() => watches.delete(watching)),
        ).pipe(Effect.tap(() => Effect.sync(() => options?.onReady?.()))),
      );
  const report = Effect.fnUntraced(function* (event: FileSystem.WatchEvent) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const changed = yield* directoryIdentity(fs, path.dirname(event.path));
    for (const { directory, events } of watches) {
      if (directory === changed) Queue.offerUnsafe(events, event);
    }
  });
  return {
    watch,
    wrapFileSystem: (fs: FileSystem.FileSystem) =>
      FileSystem.FileSystem.of({ ...fs, watch: watch(fs) }),
    save: Effect.fnUntraced(function* (file: string, contents: string) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(file, contents);
      yield* report({ _tag: "Update", path: file });
    }),
    rename: Effect.fnUntraced(function* (from: string, to: string) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.rename(from, to);
      yield* report({ _tag: "Remove", path: from });
      yield* report({ _tag: "Create", path: to });
    }),
  };
};
