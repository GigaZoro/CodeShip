// @effect-diagnostics nodeBuiltinImport:off -- opens the watches the guard replaces.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeReportedChanges, takeSilentWatches } from "./fileWatches.ts";

it.layer(NodeServices.layer)("file watches in server tests", (it) => {
  it.effect("open without a listener, name their path and refuse a missing one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const others = takeSilentWatches();

      const watcher = NodeFS.watch(directory, () => assert.fail("a silent watch reported"));
      assert.equal(watcher.listenerCount("change"), 0);
      // A watch opened before a test, as in a shared layer, is still named when that test hangs.
      assert.deepEqual(takeSilentWatches(), [...others, directory]);
      assert.deepEqual(takeSilentWatches(), [...others, directory]);
      const closed = new Promise((resolve) => watcher.once("close", resolve));
      watcher.close();
      yield* Effect.promise(() => closed);

      assert.throws(() => NodeFS.watch(`${directory}/missing`), /ENOENT/);
      assert.deepEqual(takeSilentWatches(), [directory, ...others]);
      assert.deepEqual(takeSilentWatches(), others);
    }),
  );

  it.effect("report a save or a move to the watches on its directory only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { rename, save, watch } = makeReportedChanges();
      const saved = yield* fs.makeTempDirectoryScoped();
      const other = yield* fs.makeTempDirectoryScoped();
      const ready = yield* Queue.unbounded<void>();
      const reports =
        yield* Queue.unbounded<readonly [directory: string, tag: string, path: string]>();
      for (const directory of [other, saved]) {
        yield* watch(fs)(directory, { onReady: () => Queue.offerUnsafe(ready, undefined) }).pipe(
          Stream.runForEach((event) => Queue.offer(reports, [directory, event._tag, event.path])),
          Effect.forkScoped,
        );
        yield* Queue.take(ready);
      }

      yield* save(path.join(saved, "a.json"), "{}");
      yield* save(path.join(other, "b.json"), "{}");
      yield* rename(path.join(saved, "a.json"), path.join(other, "c.json"));
      assert.deepEqual(yield* Queue.takeN(reports, 4), [
        [saved, "Update", path.join(saved, "a.json")],
        [other, "Update", path.join(other, "b.json")],
        [saved, "Remove", path.join(saved, "a.json")],
        [other, "Create", path.join(other, "c.json")],
      ]);
      assert.equal(yield* Queue.size(reports), 0);
    }),
  );

  it.effect("refuse a directory whose inode the file system does not give", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Windows names a temp folder with a "/" that `path.join` turns into "\".
      const directory = path.normalize(yield* fs.makeTempDirectoryScoped());
      const withoutInodes = FileSystem.FileSystem.of({
        ...fs,
        stat: (file) => Effect.map(fs.stat(file), (info) => ({ ...info, ino: Option.none() })),
      });
      const { save, watch } = makeReportedChanges();

      const opened = yield* Deferred.make<string>();
      const watched = yield* watch(withoutInodes)(directory, {
        onReady: () => Deferred.doneUnsafe(opened, Exit.succeed("opened")),
      }).pipe(
        Stream.runDrain,
        Effect.catchDefect(Effect.succeed),
        Effect.raceFirst(Deferred.await(opened)),
      );
      const saved = yield* save(path.join(directory, "a.json"), "{}").pipe(
        Effect.provideService(FileSystem.FileSystem, withoutInodes),
        Effect.catchDefect(Effect.succeed),
      );
      for (const refusal of [watched, saved]) assert.include(String(refusal), directory);
    }),
  );
});
