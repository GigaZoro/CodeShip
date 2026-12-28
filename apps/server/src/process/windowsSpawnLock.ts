// @effect-diagnostics nodeBuiltinImport:off - Node's own process starts sit below Effect's spawner.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another thread launches meanwhile inherits them and holds the first child's output open. Every
// thread that starts processes takes this lock around each start.
const spawnLock = new Int32Array(new SharedArrayBuffer(8));
/** Cell with the id of the thread that starts a process, 0 if none does. */
const OWNER = 0;
/** Cell that is 1 while the server's own thread waits for its turn or takes it. */
const SERVER_NEXT = 1;

// Workers own the lock by their threadId, which starts at 1.
const SERVER_THREAD = -1;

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
    const serverNext = Atomics.load(lock, ${SERVER_NEXT});
    const cell = serverNext === 0 ? ${OWNER} : ${SERVER_NEXT};
    const seen = serverNext || Atomics.compareExchange(lock, ${OWNER}, 0, threadId);
    if (seen === 0) break;
    // A change since that read ends the wait at once, so no wakeup is lost.
    const wait = Atomics.waitAsync(lock, cell, seen);
    if (!wait.async) continue;
    wait.value.then(retry);
    return false;
  }
  try {
    start();
  } finally {
    if (lock !== undefined) {
      Atomics.store(lock, ${OWNER}, 0);
      Atomics.notify(lock, ${OWNER});
    }
  }
  return true;
};
const whenAlone = (start) => void startAlone(start, () => whenAlone(start));
`;

// A worker that dies inside a start leaves the lock taken until this thread handles its exit, which
// it cannot do while it waits here. Past this limit the owner is taken for dead.
const OWNER_LIMIT_MS = 30_000;
let ownerLimitMs = OWNER_LIMIT_MS;

/**
 * Runs `start` on the server's own thread. Node's spawn returns a started child, so this has to
 * block, as the start itself does. Going before every waiting worker keeps that to the start in
 * progress.
 */
const startOnServerThread = <A>(start: () => A): A => {
  Atomics.store(spawnLock, SERVER_NEXT, 1);
  try {
    for (;;) {
      const owner = Atomics.compareExchange(spawnLock, OWNER, 0, SERVER_THREAD);
      if (owner === 0 || Atomics.wait(spawnLock, OWNER, owner, ownerLimitMs) === "timed-out") break;
    }
    return start();
  } finally {
    freeWindowsSpawnLock(SERVER_THREAD);
    Atomics.store(spawnLock, SERVER_NEXT, 0);
    Atomics.notify(spawnLock, SERVER_NEXT);
  }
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
      spawn: (options: object) => number;
    };
    const { spawn } = prototype;
    prototype.spawn = function (options) {
      return startOnServerThread(() => spawn.call(this, options));
    };
  }
  return spawnLock;
};

/** Frees the lock if this thread holds it. Call it once a worker has ended: it may have died inside a start. */
export const freeWindowsSpawnLock = (threadId: number) => {
  Atomics.compareExchange(spawnLock, OWNER, threadId, 0);
  Atomics.notify(spawnLock, OWNER);
};

/** @internal Exported for tests. */
export const __testing = {
  OWNER,
  SERVER_NEXT,
  /** Within the scope, the server's own thread takes an owner for dead after this long. */
  ownerLimit: (ms: number) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        ownerLimitMs = ms;
      }),
      () =>
        Effect.sync(() => {
          ownerLimitMs = OWNER_LIMIT_MS;
        }),
    ),
};
