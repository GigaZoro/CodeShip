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
import { vi } from "vite-plus/test";

// Pins the patched @effect/platform-node-shared cleanup (patches/@effect__platform-node-shared@4.1.5.patch).
const refuseRemovals = (refusals: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const fs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
      const rm = fs.rm;
      const calls: Array<string> = [];
      const firstRefusal = Deferred.makeUnsafe<void>();
      // Refusing synchronously puts each retry to sleep before the test can move the timers.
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

// A folder is released by the process or scan that holds it, in real time. Nobody advances a test's
// clock while a scope closes, so a retry that waited on that clock would hang the test's teardown.
it.effect("a scoped temp folder that is briefly held is removed on a retry in real time", () =>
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
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
          () => Effect.sync(() => vi.useRealTimers()),
        );
        const cleanup = yield* Effect.scoped(
          fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-scoped-" })
            .pipe(Effect.tap((directory) => Effect.sync(() => (folder = directory)))),
        ).pipe(Effect.exit, Effect.forkChild);
        yield* refused.firstRefusal;
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000));
        return { exit: yield* Fiber.join(cleanup), calls: refused.calls.length };
      }),
    );
    NodeFS.rmSync(folder, { recursive: true, force: true });

    assert.isTrue(Exit.isFailure(result.exit));
    assert.strictEqual(result.calls, 8);
  }).pipe(Effect.provide(NodeServices.layer)),
);
