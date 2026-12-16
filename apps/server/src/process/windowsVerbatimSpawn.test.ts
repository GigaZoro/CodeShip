// @effect-diagnostics nodeBuiltinImport:off -- The verbatim spawner calls Node's spawn directly.
import * as NodeChildProcess from "node:child_process";

import {
  releaseWindowsSpawnLock,
  windowsSpawnLock,
  withWindowsSpawnLock,
} from "@t3tools/shared/windowsSpawnLock";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { expect, vi } from "vite-plus/test";

import { awaitDetachedSpawn, WindowsVerbatimSpawn } from "./windowsVerbatimSpawn.ts";

vi.mock("node:child_process", { spy: true });

it.effect("reports a synchronous spawn exception as a failure", () =>
  Effect.gen(function* () {
    const error = new Error("invalid spawn options");
    const result = yield* awaitDetachedSpawn(() => {
      throw error;
    }).pipe(Effect.result);
    expect(result).toMatchObject({ _tag: "Failure", failure: error });
  }),
);

it.effect("starts no child for a caller interrupted while it waited for the spawn lock", () =>
  Effect.gen(function* () {
    const worker = 7;
    using spawn = vi
      .spyOn(NodeChildProcess, "spawn")
      .mockImplementation(() => new NodeChildProcess.ChildProcess());
    Atomics.store(windowsSpawnLock, 0, worker);
    yield* Effect.gen(function* () {
      const spawner = yield* WindowsVerbatimSpawn;
      const waiting = yield* Effect.forkChild(spawner("provider.exe", ["--flag"]), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(waiting);
      // Waiters wake in the order they began to wait, so this one runs after the interrupted spawn's.
      const after = withWindowsSpawnLock(() => undefined);
      releaseWindowsSpawnLock(worker);
      yield* Effect.promise(() => after);
    }).pipe(Effect.ensuring(Effect.sync(() => releaseWindowsSpawnLock(worker))));
    expect(spawn).not.toHaveBeenCalled();
  }),
);
