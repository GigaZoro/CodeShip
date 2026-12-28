// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another thread launches meanwhile inherits them and holds the first child's output open. Every
// worker that starts processes takes this lock around each start; it holds that worker's threadId,
// or 0. The server's own thread takes no part, as its wait would hold up every client (AB#18304).
export const windowsSpawnLock = new Int32Array(new SharedArrayBuffer(4));

/**
 * Defines two ways for a worker's source to start a process while no other worker starts one.
 * Neither blocks the worker, which goes on relaying its running children while the start waits.
 * `startAlone` returns false if it could not start at once, and calls `retry` when it may.
 * `whenAlone` retries by itself. A worker whose `workerData.lock` is undefined needs no lock.
 */
export const lockedSource = `
const { threadId, workerData: { lock } } = require("node:worker_threads");
// One wait serves every start that waits. Each then gets a turn of its own, because Node reports a
// child only after the turn that started it: a crash in the next start must not lose that child.
const retries = new Set();
const retryAll = () => {
  for (const retry of retries) setImmediate(retry);
  retries.clear();
};
const startAlone = (start, retry) => {
  while (lock !== undefined) {
    const owner = Atomics.compareExchange(lock, 0, 0, threadId);
    if (owner === 0) break;
    if (retries.size === 0) {
      // An unlock since that read ends the wait at once, so no wakeup is lost.
      const wait = Atomics.waitAsync(lock, 0, owner);
      if (!wait.async) continue;
      wait.value.then(retryAll);
    }
    retries.add(retry);
    return false;
  }
  try {
    start();
  } finally {
    if (lock !== undefined) {
      Atomics.store(lock, 0, 0);
      Atomics.notify(lock, 0);
    }
  }
  return true;
};
const whenAlone = (start) => void startAlone(start, () => whenAlone(start));
`;

/** Frees the lock if this worker holds it. Call it once the worker has ended: it may have died inside a start. */
export const freeWindowsSpawnLock = (threadId: number) => {
  Atomics.compareExchange(windowsSpawnLock, 0, threadId, 0);
  Atomics.notify(windowsSpawnLock, 0);
};
