// @effect-diagnostics nodeBuiltinImport:off -- the lock is shared with real worker threads.
import * as NodeEvents from "node:events";
import * as NodeWorkerThreads from "node:worker_threads";

import { afterEach, assert, describe, it } from "@effect/vitest";

import {
  MAIN_THREAD_OWNER,
  releaseWindowsSpawnLock,
  spawnLockedInWorker,
  spawnLockedOnMainThread,
  windowsSpawnLock,
  withWindowsSpawnLock,
} from "./windowsSpawnLock.ts";

/** A worker inside its locked spawn until `finish`; `terminate` kills it there, holding the lock. */
const workerInSpawn = async () => {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new NodeWorkerThreads.Worker(
    `const { parentPort, threadId, workerData } = require("node:worker_threads");
const spawnLocked = ${spawnLockedInWorker.toString()};
spawnLocked(workerData.lock, threadId, () => {
  parentPort.postMessage("held");
  Atomics.wait(workerData.gate, 0, 0);
});
parentPort.postMessage("released");`,
    { eval: true, workerData: { lock: windowsSpawnLock, gate } },
  );
  const threadId = worker.threadId;
  const exited = NodeEvents.EventEmitter.once(worker, "exit");
  await NodeEvents.EventEmitter.once(worker, "message");
  return {
    threadId,
    exited,
    finish: async () => {
      const released = NodeEvents.EventEmitter.once(worker, "message");
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      await released;
      await exited;
    },
    terminate: async () => {
      await worker.terminate();
      await exited;
    },
  };
};

afterEach(() => {
  Atomics.store(windowsSpawnLock, 0, 0);
});

describe("windowsSpawnLock", () => {
  it("lets the main thread wait without blocking until a worker's spawn releases the lock", async () => {
    const worker = await workerInSpawn();
    let ran = false;
    const main = withWindowsSpawnLock(() => {
      ran = true;
      return Atomics.load(windowsSpawnLock, 0);
    });
    assert.isFalse(ran);

    // The worker's messages reach this thread only while its event loop runs.
    await worker.finish();

    assert.equal(await main, MAIN_THREAD_OWNER);
    assert.equal(Atomics.load(windowsSpawnLock, 0), 0);
  });

  it("frees the lock of a worker that died holding it and wakes the waiting main thread", async () => {
    const worker = await workerInSpawn();
    const main = withWindowsSpawnLock(() => Atomics.load(windowsSpawnLock, 0));
    await worker.terminate();
    assert.equal(Atomics.load(windowsSpawnLock, 0), worker.threadId);

    releaseWindowsSpawnLock(worker.threadId);

    assert.equal(await main, MAIN_THREAD_OWNER);
  });

  it("leaves a lock another thread holds alone when a thread releases it", () => {
    Atomics.store(windowsSpawnLock, 0, 77);

    releaseWindowsSpawnLock(78);

    assert.equal(Atomics.load(windowsSpawnLock, 0), 77);
  });

  it("takes over on the main thread from a worker stuck in its spawn past the bound", async () => {
    const worker = await workerInSpawn();

    const owner = spawnLockedOnMainThread(() => Atomics.load(windowsSpawnLock, 0));

    assert.equal(owner, MAIN_THREAD_OWNER);
    await worker.finish();
    assert.equal(Atomics.load(windowsSpawnLock, 0), 0);
  });
});
