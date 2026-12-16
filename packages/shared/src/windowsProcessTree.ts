import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import { attachWindowsJob, windowsJobOf, type WindowsJob } from "./windowsJob.ts";
import { owningWindowsJobs } from "./windowsJobSpawner.ts";

/** Process ids are diagnostic only; stopping requires retained OS membership. */
export interface WindowsProcessTreeRoot {
  readonly pid: number;
  readonly job?: WindowsJob;
}

/** Runs a spawn and pairs its handle with the root a stop of its tree needs. */
export const withWindowsTreeRoot = <A extends { readonly pid: number }, E, R>(
  spawn: Effect.Effect<A, E, R>,
): Effect.Effect<{ readonly handle: A; readonly root: WindowsProcessTreeRoot }, E, R> =>
  Effect.suspend(() => {
    return Effect.map(spawn, (handle) => {
      const job = windowsJobOf(handle);
      return { handle, root: { pid: handle.pid, ...(job === undefined ? {} : { job }) } };
    });
  });

/** Share successful cleanup, but retry a failed stop while retaining the same job ownership. */
export const withWindowsTreeStop = Effect.fn("WindowsProcessTree.withStop")(function* <
  A extends { readonly pid: number },
  E,
  R,
>(spawn: Effect.Effect<A, E, R>) {
  const { handle, root } = yield* withWindowsTreeRoot(spawn);
  const stopTree = yield* Effect.cachedWithTTL(stopWindowsProcessTree(root), (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  );
  return { handle, root, stopTree };
});

const stopFailed = (root: WindowsProcessTreeRoot, tag: PlatformError.SystemErrorTag, why: string) =>
  PlatformError.systemError({
    _tag: tag,
    module: "ChildProcess",
    method: "kill",
    pathOrDescriptor: root.pid,
    description: `Could not stop the process tree of ${root.pid}: ${why}`,
  });

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];

const beneath = new WeakMap<Spawner, Spawner>();

/** The spawner beneath `endingWindowsTrees`, for code that stops its processes' trees itself. */
export const withoutWindowsTreeEnding = (spawner: Spawner): Spawner =>
  beneath.get(spawner) ?? spawner;

/**
 * Stops the tree in band through the handle that owns its job's host, which bounds the stop. A host
 * that exited already ended its job: it empties it before it exits, and its last job handle closes
 * with it, ending what remains.
 */
export const stopWindowsProcessTree = Effect.fn("WindowsProcessTree.stop")(function* (
  root: WindowsProcessTreeRoot,
) {
  if (root.job?.hostExited) return;
  if (root.job?.stop === undefined)
    return yield* stopFailed(root, "BadResource", "No owned Windows job can stop this tree");
  yield* root.job.stop;
});

/**
 * A function that starts a stop of a tree at once, for a Node callback such as a child's `exit`, and
 * returns its completion, which never rejects: a failure is logged. The stop outlives the caller's
 * scope, so code that ends with the server awaits it.
 */
export const windowsTreeStopper = Effect.map(Effect.context<never>(), (context) => {
  const runPromise = Effect.runPromiseWith(context);
  return (root: WindowsProcessTreeRoot): Promise<void> =>
    runPromise(stopWindowsProcessTree(root).pipe(Effect.ignoreCause({ log: "Error" })));
});

/**
 * On Windows, a scope that closes while its process runs stops the process's job, as a process group
 * does on POSIX. Rewrapping keeps one owner, so one stop. An unreferenced process outlives its scope.
 * A pipeline fails: its handle reports only the last process, so earlier ones' leftovers would survive.
 */
export const endingWindowsTrees = (spawner: Spawner, platform: NodeJS.Platform): Spawner => {
  if (platform !== "win32") return spawner;
  const inner = withoutWindowsTreeEnding(spawner);
  const owner = owningWindowsJobs(inner, platform);
  const wrapped = ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (command._tag === "PipedCommand") {
        return yield* PlatformError.badArgument({
          module: "ChildProcess",
          method: "spawn",
          description:
            "endingWindowsTrees ends one process's tree; spawn a pipeline's stages one by one",
        });
      }
      const handle = yield* owner.spawn(command);
      let referenced = true;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (referenced && (yield* handle.isRunning)) yield* handle.kill();
        }).pipe(Effect.ignore({ log: "Error" })),
      );
      const wrappedHandle = ChildProcessSpawner.makeHandle({
        ...handle,
        unref: handle.unref.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              referenced = false;
            }),
          ),
          Effect.map((reref) =>
            reref.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  referenced = true;
                }),
              ),
            ),
          ),
        ),
      });
      const job = windowsJobOf(handle);
      if (job !== undefined) attachWindowsJob(wrappedHandle, job);
      return wrappedHandle;
    }),
  );
  beneath.set(wrapped, inner);
  return wrapped;
};
