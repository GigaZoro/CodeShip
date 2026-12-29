// @effect-diagnostics nodeBuiltinImport:off -- Exercises scripts/dev.ts in a real Node subprocess.
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { layerLiftedProcessDeadlines } from "../src/testUtils/liftedProcessDeadlines.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, layerLiftedProcessDeadlines);
const devScriptPath = NodeURL.fileURLToPath(new URL("./dev.ts", import.meta.url));

const runDevNoWatch = Effect.fn("devScript.runNoWatch")(function* (args: ReadonlyArray<string>) {
  const node = yield* HostProcess.ExecutablePath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(node, [devScriptPath, ...args], {
      env: { T3CODE_DEV_NO_WATCH: "1" },
    }),
  );
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode,
    },
    { concurrency: "unbounded" },
  );
});

it.live("exits immediately with the child's status on failure when T3CODE_DEV_NO_WATCH=1", () =>
  Effect.gen(function* () {
    const result = yield* runDevNoWatch(["--definitely-not-a-valid-cli-flag"]);
    assert.notStrictEqual(Number(result.exitCode), 0);
    assert.notInclude(result.stdout, "Waiting for file changes before restarting");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("exits 0 immediately after a clean exit when T3CODE_DEV_NO_WATCH=1", () =>
  Effect.gen(function* () {
    const result = yield* runDevNoWatch(["--version"]);
    assert.strictEqual(Number(result.exitCode), 0, result.stderr);
    assert.notInclude(result.stdout, "Waiting for file changes before restarting");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
