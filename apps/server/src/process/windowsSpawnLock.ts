// @effect-diagnostics nodeBuiltinImport:off - Node's own process starts sit below Effect's spawner.
import * as NodeChildProcess from "node:child_process";

// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another thread launches meanwhile inherits them and holds the first child's output open. Every
// thread that starts processes takes this lock around each start. It holds the owner's id, 0 if free.
const spawnLock = new Int32Array(new SharedArrayBuffer(4));

// Workers own the lock by their threadId, which starts at 1.
const SERVER_THREAD = -1;

/**
 * Antivirus or a busy disk can hold a worker's start for seconds. The server answers no request
 * while it waits, so past this it starts its child anyway and risks the inherited pipe.
 */
const SERVER_THREAD_WAIT_MS = 1_000;

/** Runs `launch` while no other thread starts a process. Workers run its source text, so it uses only globals. */
function launchAlone<A>(
  lock: Int32Array<SharedArrayBuffer>,
  owner: number,
  launch: () => A,
  maxWaitMs = Infinity,
): A {
  const deadline = performance.now() + maxWaitMs;
  // Wait on the owner compareExchange saw: an unlock after it changes the value, so no wakeup is lost.
  for (let seen; (seen = Atomics.compareExchange(lock, 0, 0, owner)) !== 0;) {
    const waitMs = Math.max(0, deadline - performance.now());
    if (Atomics.wait(lock, 0, seen, waitMs) === "timed-out") return launch();
  }
  try {
    return launch();
  } finally {
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  }
}

/** Defines `locked(launch)` in a worker's source; its `workerData.lock` is undefined where starts need no lock. */
export const lockedSource = `
const { threadId, workerData: { lock } } = require("node:worker_threads");
const launchAlone = ${launchAlone.toString()};
const locked = (launch) => (lock === undefined ? launch() : launchAlone(lock, threadId, launch));
`;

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
      return launchAlone(
        spawnLock,
        SERVER_THREAD,
        () => spawn.call(this, options),
        SERVER_THREAD_WAIT_MS,
      );
    };
  }
  return spawnLock;
};

/**
 * Call once a worker has ended. Its thread may have died holding the lock, or between its unlock
 * and notify, or after a notify woke it: free the lock and wake every waiter so none sleeps on it.
 */
export const freeWindowsSpawnLock = (threadId: number) => {
  Atomics.compareExchange(spawnLock, 0, threadId, 0);
  Atomics.notify(spawnLock, 0);
};
