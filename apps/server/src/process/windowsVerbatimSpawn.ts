// @effect-diagnostics nodeBuiltinImport:off - Effect's spawner has no windowsVerbatimArguments option.
import * as NodeChildProcess from "node:child_process";

import { withWindowsSpawnLock } from "@t3tools/shared/windowsSpawnLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type WindowsVerbatimSpawner = (
  command: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<void, Error>;

const toError = (error: unknown) =>
  error instanceof Error ? error : new Cause.UnknownError(error);

const watchDetached = (
  child: NodeChildProcess.ChildProcess,
  resume: (effect: Effect.Effect<void, Error>) => void,
) => {
  child.once("error", (error) => resume(Effect.fail(error)));
  child.once("spawn", () => {
    child.unref();
    resume(Effect.void);
  });
};

/** Succeeds once a detached child has started and no longer holds this process open; fails if it cannot start. */
export const awaitDetachedSpawn = (spawn: () => NodeChildProcess.ChildProcess) =>
  Effect.callback<void, Error>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = spawn();
    } catch (error) {
      resume(Effect.fail(toError(error)));
      return;
    }
    watchDetached(child, resume);
  });

// The spawn lock keeps the long-lived child from inheriting a pipe a worker's spawn has open. A caller
// interrupted while it waited for the lock no longer wants the child.
const spawnDetachedVerbatim: WindowsVerbatimSpawner = (command, args) =>
  Effect.callback<void, Error>((resume, signal) => {
    void withWindowsSpawnLock(() => {
      if (signal.aborted) return;
      watchDetached(
        NodeChildProcess.spawn(command, args, {
          detached: true,
          stdio: "ignore",
          windowsVerbatimArguments: true,
        }),
        resume,
      );
    }).catch((error: unknown) => resume(Effect.fail(toError(error))));
  });

export const WindowsVerbatimSpawn = Context.Reference<WindowsVerbatimSpawner>(
  "t3/process/WindowsVerbatimSpawn",
  { defaultValue: () => spawnDetachedVerbatim },
);
