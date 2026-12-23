// @effect-diagnostics nodeBuiltinImport:off - Stops the worker that holds real lock files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { tryLockFile } from "./fileLocks.ts";

const started = vi.hoisted(() => ({ workers: new Array<NodeWorkerThreads.Worker>() }));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class Worker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      started.workers.push(this);
    }
  }
  return { ...actual, Worker };
});

describe("tryLockFile", () => {
  let root: string;
  beforeEach(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-file-locks-"));
  });
  afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

  it("gives a lock up when its worker stops before it answers", async () => {
    const file = NodePath.join(root, "lock");
    const lock = await tryLockFile(file);
    // The wait keeps the worker from reading the close before it stops.
    const waiting = tryLockFile(file, 500);
    const closed = lock!.close();
    const stopped = started.workers.at(-1)!.terminate();
    await expect(waiting).rejects.toThrow("file lock worker ended");
    await expect(closed).resolves.toBeUndefined();
    await stopped;

    const next = await tryLockFile(file);
    expect(next).not.toBeNull();
    expect(started.workers).toHaveLength(2);
    await next!.close();
  });
});
