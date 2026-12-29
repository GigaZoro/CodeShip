// @effect-diagnostics nodeBuiltinImport:off -- Spawns native Node ESM to load deferred server entrypoints directly.
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { layerLiftedProcessDeadlines } from "./testUtils/liftedProcessDeadlines.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, layerLiftedProcessDeadlines);

const assertLoadsUnderNativeNodeEsm = Effect.fn("nativeEntrypoints.assertLoads")(function* (
  relativePath: string,
) {
  const node = yield* HostProcess.ExecutablePath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const entryPath = NodeURL.fileURLToPath(new URL(relativePath, import.meta.url));
  const child = yield* spawner.spawn(ChildProcess.make(node, [entryPath]));
  const { stdout, stderr, exitCode } = yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode,
    },
    { concurrency: "unbounded" },
  );
  assert.strictEqual(
    Number(exitCode),
    0,
    `${relativePath} failed to load under native Node ESM:\n${stderr || stdout}`,
  );
});

// Vitest's module runner hides native Node ESM circular-import TDZ errors that break `vp run dev`
// and scenarios when deferred CLI entrypoints load from TypeScript source.
it.live("loads server.ts under native Node ESM without initialization errors", () =>
  assertLoadsUnderNativeNodeEsm("./server.ts").pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live(
  "loads orchestration-v2/runtimeLayer.ts under native Node ESM without initialization errors",
  () =>
    assertLoadsUnderNativeNodeEsm("./orchestration-v2/runtimeLayer.ts").pipe(
      Effect.scoped,
      Effect.provide(layerTest),
    ),
);

it.live("loads binCli.ts under native Node ESM without initialization errors", () =>
  assertLoadsUnderNativeNodeEsm("./binCli.ts").pipe(Effect.scoped, Effect.provide(layerTest)),
);
