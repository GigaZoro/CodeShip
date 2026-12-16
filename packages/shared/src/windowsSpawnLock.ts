/**
 * Held across each synchronous Windows spawn: libuv < 1.53.0 lets a concurrent spawn inherit a
 * child's stdio pipes, delaying its EOF. 0 when free, else a worker's threadId or MAIN_THREAD_OWNER.
 * Delete this module once Node bundles libuv 1.53.0 or later (AB#12671).
 */
export const windowsSpawnLock = new Int32Array(new SharedArrayBuffer(4));

/** threadId 0 is the main thread, which is also the free value. */
export const MAIN_THREAD_OWNER = -1;

// A worker holds the lock only inside a synchronous spawn, which takes milliseconds. One stuck in
// CreateProcess past this bound is taken over: a stalled event loop costs more than a delayed EOF.
const MAIN_THREAD_WAIT_MS = 1_000;

/**
 * Inlined into worker sources, so it must not capture module state. It blocks the calling thread
 * while another holds the lock, so only worker threads call it.
 */
export function spawnLockedInWorker<T>(
  lock: Int32Array | undefined,
  owner: number,
  launch: () => T,
): T {
  if (lock === undefined) return launch();
  // Wait on the owner compareExchange saw: a release after it changes the value, so no wakeup is lost.
  for (let held; (held = Atomics.compareExchange(lock, 0, 0, owner)) !== 0;)
    Atomics.wait(lock, 0, held);
  try {
    return launch();
  } finally {
    // Releasing only our own hold keeps a takeover by the main thread intact.
    Atomics.compareExchange(lock, 0, owner, 0);
    Atomics.notify(lock, 0);
  }
}

const release = (owner: number) => {
  Atomics.compareExchange(windowsSpawnLock, 0, owner, 0);
  Atomics.notify(windowsSpawnLock, 0);
};

/** Frees the lock a worker held when it died, which its threadId still names. */
export const releaseWindowsSpawnLock = (threadId: number) => release(threadId);

/** For main-thread spawns that may await: waits without blocking the event loop. */
export const withWindowsSpawnLock = async <T>(launch: () => T): Promise<T> => {
  for (
    let held;
    (held = Atomics.compareExchange(windowsSpawnLock, 0, 0, MAIN_THREAD_OWNER)) !== 0;
  ) {
    const wait = Atomics.waitAsync(windowsSpawnLock, 0, held);
    if (wait.async) await wait.value;
  }
  try {
    return launch();
  } finally {
    release(MAIN_THREAD_OWNER);
  }
};

/**
 * For a main-thread spawn a caller needs synchronously, such as an SDK's spawn callback. Only a
 * worker inside its spawn can hold the lock here, so the wait is that spawn's length, bounded by
 * MAIN_THREAD_WAIT_MS. A worker that died holding it is released by its pool when it exits.
 */
export const spawnLockedOnMainThread = <T>(launch: () => T): T => {
  const deadline = performance.now() + MAIN_THREAD_WAIT_MS;
  for (
    let held;
    (held = Atomics.compareExchange(windowsSpawnLock, 0, 0, MAIN_THREAD_OWNER)) !== 0;
  ) {
    const left = deadline - performance.now();
    if (left > 0) Atomics.wait(windowsSpawnLock, 0, held, left);
    else if (Atomics.compareExchange(windowsSpawnLock, 0, held, MAIN_THREAD_OWNER) === held) break;
  }
  try {
    return launch();
  } finally {
    release(MAIN_THREAD_OWNER);
  }
};
