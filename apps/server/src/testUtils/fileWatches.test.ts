// @effect-diagnostics nodeBuiltinImport:off -- opens the watches the guard replaces.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, it } from "@effect/vitest";
import { nestedVitest } from "@t3tools/shared/testing/nestedVitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeReportedChanges, takeSilentWatches } from "./fileWatches.ts";

const sameFileSystem = (fs: FileSystem.FileSystem) => fs;

/** Temp folders share a device and differ by inode. Here they share an inode and differ by device. */
const swapDeviceAndInode = (fs: FileSystem.FileSystem) =>
  FileSystem.FileSystem.of({
    ...fs,
    stat: (file) =>
      Effect.map(fs.stat(file), (info) => ({
        ...info,
        dev: Option.getOrThrow(info.ino),
        ino: Option.some(info.dev),
      })),
  });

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

  it.effect.each([
    { differ: "inode", from: sameFileSystem },
    { differ: "device", from: swapDeviceAndInode },
  ])(
    "report a change only to the watches on its directory when two differ by $differ",
    ({ from }) =>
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
      }).pipe(Effect.updateService(FileSystem.FileSystem, from)),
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

it("a node:fs/promises watch reports nothing either, until its signal ends it", async ({
  onTestFinished,
}) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-promised-watch-"));
  onTestFinished(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const others = takeSilentWatches();
  const next = (path: string, signal?: AbortSignal) =>
    NodeFSP.watch(path, { signal })
      [Symbol.asyncIterator]()
      .next()
      .then(
        () => "reported",
        (error: NodeJS.ErrnoException) => error.code,
      );

  const ended = new AbortController();
  const waiting = next(directory, ended.signal);
  assert.deepEqual(takeSilentWatches(), [...others, directory]);
  ended.abort();
  assert.equal(await waiting, "ABORT_ERR");
  assert.deepEqual(takeSilentWatches(), [directory, ...others]);

  assert.equal(await next(NodePath.join(directory, "missing")), "ENOENT");
  assert.deepEqual(takeSilentWatches(), others);
});

const nested = nestedVitest({
  packageDir: NodePath.join(import.meta.dirname, "../.."),
  files: {
    "package.json": '{"name":"watches","type":"module"}',
    "vite.config.mjs": `export default { test: ${JSON.stringify({
      setupFiles: [NodePath.join(import.meta.dirname, "serverTestEnv.setup.ts")],
      testTimeout: 60_000,
    })} };`,
    "watches.test.mjs": `
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import { describe, it } from "vite-plus/test";

NodeFS.mkdirSync("settings");
const change = async (signal) => {
  const watcher = NodeFS.watch("settings");
  try {
    await NodeEvents.once(watcher, "change", { signal });
  } finally {
    watcher.close();
  }
};
describe.concurrent("a run that stops at its first failure", () => {
  it("waits for a change until its time is up", ({ signal }) => change(signal), 500);
  it("waits for a change until the run stops", ({ signal }) => change(signal));
});
`,
  },
  args: ["--bail=1"],
});
afterAll(nested.end);

it("a test out of time names the paths it watched, and a cancelled one does not", async ({
  signal,
}) => {
  const { terminal } = await nested.run(signal);
  assert.match(terminal, /Tests\s+1 failed \| 1 skipped \(2\)/);
  assert.deepEqual(
    Array.from(terminal.matchAll(/This test had (.+) watched\./g), ([, paths]) => paths),
    ["settings"],
  );
});
