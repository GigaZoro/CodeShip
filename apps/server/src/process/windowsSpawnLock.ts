// @effect-diagnostics nodeBuiltinImport:off - Node's own process starts sit below Effect's spawner.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another thread launches meanwhile inherits them and holds the first child's output open. Every
// thread that starts processes takes this lock around each start. Its one cell holds the threadId
// of the worker that starts a process, or 0.
const spawnLock = new Int32Array(new SharedArrayBuffer(4));
// Set on top of that while the server's own thread waits for its turn or takes it. A worker takes
// the lock by changing 0 to its id, so none can slip in before a server that waits.
const SERVER = 1 << 30;

/**
 * Defines two ways for a worker's source to start a process while no other thread starts one.
 * Neither blocks the worker, which goes on relaying its running children while the start waits.
 * `startAlone` returns false if it could not start at once, and calls `retry` when it may.
 * `whenAlone` retries by itself. A worker whose `workerData.lock` is undefined needs no lock.
 */
export const lockedSource = `
const { threadId, workerData: { lock } } = require("node:worker_threads");
const startAlone = (start, retry) => {
  while (lock !== undefined) {
    const seen = Atomics.compareExchange(lock, 0, 0, threadId);
    if (seen === 0) break;
    // A change since that read ends the wait at once, so no wakeup is lost.
    const wait = Atomics.waitAsync(lock, 0, seen);
    if (!wait.async) continue;
    wait.value.then(retry);
    return false;
  }
  try {
    start();
  } finally {
    if (lock !== undefined) {
      Atomics.and(lock, 0, ${SERVER});
      Atomics.notify(lock, 0);
    }
  }
  return true;
};
const whenAlone = (start) => void startAlone(start, () => whenAlone(start));
`;

// A worker that dies inside a start leaves the lock taken until this thread handles its exit, which
// it cannot do while it waits here. The job host gives a start as long.
let startLimitMs = 30_000;

/**
 * Runs `start` for a child of the server's own thread. Node's spawn returns a started child, so this
 * has to block, as the start itself does. Going before every waiting worker keeps that to the start
 * in progress. If that one takes too long, this one fails: it never runs beside it.
 */
const startOnServerThread = (child: NodeChildProcess.ChildProcess, start: () => number) => {
  Atomics.or(spawnLock, 0, SERVER);
  try {
    for (;;) {
      const seen = Atomics.load(spawnLock, 0);
      if (seen === SERVER) return start();
      if (Atomics.wait(spawnLock, 0, seen, startLimitMs) === "timed-out") break;
    }
  } finally {
    Atomics.and(spawnLock, 0, ~SERVER);
    Atomics.notify(spawnLock, 0);
  }
  const error = new Error(
    `Windows did not finish starting another process within ${startLimitMs / 1000} s, so this one was not started.`,
  );
  // What Node does at the process limit: a child without a pid or streams, then these events.
  // Callers handle those, while a throw would be a defect in an Effect.callback.
  process.nextTick(() => {
    child.emit("error", error);
    child.emit("close", -1, null);
  });
  return -1;
};

let serverThreadJoined = false;

/**
 * The lock for a worker that starts processes. From then on the server's own thread takes it too:
 * Node starts every child but those of the *Sync calls through `ChildProcess.prototype.spawn`,
 * which its types leave out.
 */
export const joinWindowsSpawnLock = () => {
  if (!serverThreadJoined) {
    serverThreadJoined = true;
    const prototype = NodeChildProcess.ChildProcess.prototype as unknown as {
      spawn: (this: NodeChildProcess.ChildProcess, options: object) => number;
    };
    const { spawn } = prototype;
    prototype.spawn = function (options) {
      return startOnServerThread(this, () => spawn.call(this, options));
    };
  }
  return spawnLock;
};

/** Frees the lock if this worker holds it. Call it once the worker has ended: it may have died inside a start. */
export const freeWindowsSpawnLock = (threadId: number) => {
  Atomics.compareExchange(spawnLock, 0, threadId, 0);
  Atomics.notify(spawnLock, 0);
};

/** @internal Exported for tests. */
export const __testing = {
  SERVER,
  /** Within the scope, the server's own thread waits this long for the start in progress. */
  startLimit: (ms: number) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const before = startLimitMs;
        startLimitMs = ms;
        return before;
      }),
      (before) =>
        Effect.sync(() => {
          startLimitMs = before;
        }),
    ),
};
