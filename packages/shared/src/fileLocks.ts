// @effect-diagnostics nodeBuiltinImport:off - Standalone landing and the server share OS-released SQLite locks.
import * as NodeWorkerThreads from "node:worker_threads";

// These files only hold locks. A disk journal could be mistaken for another one of them.
const workerSource = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort } = require("node:worker_threads");
const locks = new Map();
const tryLock = (file, timeout) => {
  const database = new DatabaseSync(file, { timeout });
  try {
    database.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    return database;
  } catch (error) {
    database.close();
    if ((error.errcode & 0xff) === 5) return null;
    throw error;
  }
};
parentPort.on("message", ({ id, file, timeout, close }) => {
  try {
    if (close !== undefined) {
      locks.get(close).close();
      locks.delete(close);
      parentPort.postMessage({ id, done: true });
      return;
    }
    const database = tryLock(file, timeout);
    if (database) locks.set(id, database);
    parentPort.postMessage({ id, done: database !== null });
  } catch (error) {
    parentPort.postMessage({ id, error });
  }
});
`;

type Request = { readonly file: string; readonly timeout: number } | { readonly close: number };
type Reply = { readonly id: number } & ({ readonly done: boolean } | { readonly error: unknown });

export interface FileLock {
  /** Gives the lock up. It is free for others once this settles; later calls do nothing more. */
  readonly close: () => Promise<void>;
}

function startWorker() {
  const worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
  const pending = new Map<number, PromiseWithResolvers<boolean>>();
  let running = true;
  const stop = (cause: Error) => {
    running = false;
    if (current === host) current = undefined;
    for (const reply of pending.values()) reply.reject(cause);
    pending.clear();
  };
  worker.on("message", (reply: Reply) => {
    const request = pending.get(reply.id);
    pending.delete(reply.id);
    // The held locks must not keep a finished process alive; its exit frees them.
    if (pending.size === 0) worker.unref();
    if ("error" in reply) request?.reject(reply.error);
    else request?.resolve(reply.done);
  });
  worker.on("error", stop);
  worker.on("exit", (code) => stop(new Error(`The file lock worker ended with code ${code}.`)));
  const host = {
    // A stopped worker took its locks with it.
    isRunning: () => running,
    request(id: number, input: Request) {
      const reply = Promise.withResolvers<boolean>();
      pending.set(id, reply);
      if (pending.size === 1) worker.ref();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      worker.postMessage({ id, ...input });
      return reply.promise;
    },
  };
  return host;
}

let current: ReturnType<typeof startWorker> | undefined;
let nextId = 0;

/**
 * Locks `file`, creating it, until the lock is closed or this process ends. Null when another holder has it for all
 * of `timeoutMs`. SQLite locks files only synchronously, so one worker does it for the process, in the order asked:
 * a request that waits holds up the ones after it.
 */
export async function tryLockFile(file: string, timeoutMs = 0): Promise<FileLock | null> {
  const host = (current ??= startWorker());
  const id = nextId++;
  if (!(await host.request(id, { file, timeout: timeoutMs }))) return null;
  const giveUp = async () => {
    if (!host.isRunning()) return;
    try {
      await host.request(nextId++, { close: id });
    } catch (error) {
      if (host.isRunning()) throw error;
    }
  };
  let closed: Promise<void> | undefined;
  return { close: () => (closed ??= giveUp()) };
}
