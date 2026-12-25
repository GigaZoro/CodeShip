// @effect-diagnostics nodeBuiltinImport:off -- deletes the folder `nestedVitest` made.
/**
 * One run of `nestedVitest`, in a process of its own: a test process can end at any time without
 * cleaning up, as when its own run is interrupted. This one sees its stdin close then, ends the run's
 * processes and deletes the folder. Its arguments are the folder and what Node runs in it.
 */
import * as NodeFS from "node:fs";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";

import { layerHeldProcessGroups } from "../processGroup.ts";

/** For Vitest to close its browser, which leads a process group of its own. */
const STOP_GRACE = "5 seconds";

const [folder = "", ...args] = process.argv.slice(2);

const run = Effect.gen(function* () {
  const child = yield* ChildProcess.make(process.execPath, args, {
    cwd: folder,
    extendEnv: true,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    forceKillAfter: STOP_GRACE,
  });
  return yield* child.exitCode;
}).pipe(
  Effect.scoped,
  Effect.onInterrupt(() =>
    Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
  ),
);

const testProcessEnded = Effect.gen(function* () {
  const { stdin } = yield* Stdio.Stdio;
  yield* Effect.ignore(Stream.runDrain(stdin));
  return yield* Effect.interrupt;
});

NodeRuntime.runMain(
  Effect.raceFirst(run, testProcessEnded).pipe(
    Effect.provide(layerHeldProcessGroups.pipe(Layer.provideMerge(NodeServices.layer))),
    // At once: the open stdin would keep this process alive.
    Effect.flatMap((code) => Effect.sync(() => process.exit(code))),
  ),
);
