// @effect-diagnostics nodeBuiltinImport:off -- Stands in for node:fs rm, which the patched cleanup calls directly.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

// Pins the patched @effect/platform-node-shared cleanup (patches/@effect__platform-node-shared@4.1.5.patch).
const refuseRemovals = (refusals: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const fs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
      const rm = fs.rm;
      const calls: Array<string> = [];
      const firstRefusal = Deferred.makeUnsafe<void>();
      // Refusing synchronously puts each retry to sleep before the test can move the clock.
      fs.rm = ((path: string, options: NodeFS.RmOptions, callback: NodeFS.NoParamCallback) => {
        calls.push(path);
        if (calls.length > refusals) return rm(path, options, callback);
        Deferred.doneUnsafe(firstRefusal, Effect.void);
        callback(
          Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), {
            code: "EBUSY",
            syscall: "rmdir",
            path,
          }),
        );
      }) as typeof rm;
      NodeModule.syncBuiltinESMExports();
      return { calls, firstRefusal: Deferred.await(firstRefusal), restore: () => (fs.rm = rm) };
    }),
    ({ restore }) =>
      Effect.sync(() => {
        restore();
        NodeModule.syncBuiltinESMExports();
      }),
  );

it.live("a scoped temp folder Windows briefly refuses to remove is removed on a retry", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const refused = yield* refuseRemovals(2);

    const folder = yield* Effect.scoped(
      fileSystem.makeTempDirectoryScoped({ prefix: "t3-scoped-" }),
    );

    assert.isFalse(NodeFS.existsSync(folder));
    assert.deepEqual(refused.calls, [folder, folder, folder]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a scoped temp folder that stays locked fails after one bounded retry budget", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    let folder = "";
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const refused = yield* refuseRemovals(Number.POSITIVE_INFINITY);
        const cleanup = yield* Effect.scoped(
          fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-scoped-" })
            .pipe(Effect.tap((directory) => Effect.sync(() => (folder = directory)))),
        ).pipe(Effect.exit, Effect.forkChild);
        yield* refused.firstRefusal;
        yield* TestClock.adjust("1 minute");
        return { exit: yield* Fiber.join(cleanup), calls: refused.calls.length };
      }),
    );
    NodeFS.rmSync(folder, { recursive: true, force: true });

    assert.isTrue(Exit.isFailure(result.exit));
    assert.strictEqual(result.calls, 8);
  }).pipe(Effect.provide(NodeServices.layer)),
);
