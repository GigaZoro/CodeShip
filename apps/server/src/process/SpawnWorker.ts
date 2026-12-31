// @effect-diagnostics nodeBuiltinImport:off - worker threads and Node streams implement the platform spawner boundary.
import * as NodeEvents from "node:events";
import type * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  launchInOwnScope,
  processLaunches,
  waitForWorker,
  whileHearing,
} from "@t3tools/shared/processDeadline";
import {
  type BeginStart,
  sleepOutsideStarts,
  StartTurns,
  windowsStartTurns,
} from "@t3tools/shared/processStartTurns";
import { type WindowsJob, windowsJobOf } from "@t3tools/shared/windowsJob";
import {
  type WindowsProcessTreeRoot,
  windowsStopTreeArgs,
} from "@t3tools/shared/windowsProcessTreeScript";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";

// Windows runs CreateProcess synchronously on the calling thread, and antivirus or a busy disk can
// hold it for seconds; Linux's spawn waits for chdir and the PATH search, which a hung mount
// stalls. Workers own the children, so only the worker waits.
const MAX_STARTS_AT_ONCE = 4;
const MAX_IDLE_WORKERS = 1;
const STOP_LIMIT = Duration.seconds(30);

type ToWorker =
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly options: NodeChildProcess.SpawnOptions;
    }
  | { readonly type: "write"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | { readonly type: "end"; readonly id: number; readonly fd: number }
  | { readonly type: "flow"; readonly id: number; readonly fd: number; readonly paused: boolean }
  | { readonly type: "destroy"; readonly id: number; readonly fd: number }
  | { readonly type: "kill"; readonly id: number; readonly signal: NodeJS.Signals | number }
  | { readonly type: "sync"; readonly id: number };

interface SerializedError {
  readonly message: string;
  readonly [key: string]: unknown;
}

type FromWorker =
  /** The worker is out of its start, whose child it already reported. */
  | { readonly type: "over" }
  /** It has reported all it knew of its children when it read the `sync`. */
  | { readonly type: "synced"; readonly id: number }
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly pid: number | undefined;
      /** Wall-clock milliseconds around the worker's own spawn() call, which creates the process. */
      readonly createdFrom: number;
      readonly createdTo: number;
    }
  | { readonly type: "error"; readonly id: number; readonly error: SerializedError }
  | { readonly type: "data"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | {
      readonly type: "written";
      readonly id: number;
      readonly fd: number;
      readonly error?: SerializedError;
    }
  | { readonly type: "eof"; readonly id: number; readonly fd: number }
  | { readonly type: "finished"; readonly id: number; readonly fd: number }
  | {
      readonly type: "stream-error";
      readonly id: number;
      readonly fd: number;
      readonly error: SerializedError;
    }
  | {
      readonly type: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly endedAt: number;
      /** Others were left in its process group, looked up before its number could be another's. */
      readonly leftGroup: boolean;
    }
  | { readonly type: "close"; readonly id: number };

// Inline source runs from bundles, asar archives and single-executable builds without module files.
const workerSource = `
const { parentPort } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const children = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const serialize = (error) => {
  const out = { message: String(error && error.message) };
  for (const key of ["code", "errno", "syscall", "path", "spawnargs"]) {
    if (error && error[key] !== undefined) out[key] = error[key];
  }
  return out;
};
const hasGroup = ({ pid }) => {
  if (process.platform === "win32") return false;
  try {
    return process.kill(-pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
};
// The poll between two immediates relays what a start held back of the other children.
const afterPoll = (done) => setImmediate(() => setImmediate(done));
const start = (request) => {
  const { id } = request;
  const createdFrom = Date.now();
  let child;
  try {
    child = spawn(request.command, request.args, request.options);
  } catch (error) {
    // The caller hears this as a failed launch, which ends with a close like any other.
    post({ type: "error", id, error: serialize(error) });
    post({ type: "close", id });
    return;
  }
  const createdTo = Date.now();
  children.set(id, child);
  child.on("spawn", () => post({ type: "spawn", id, pid: child.pid, createdFrom, createdTo }));
  child.on("error", (error) => post({ type: "error", id, error: serialize(error) }));
  child.on("exit", (code, signal) => post({ type: "exit", id, code, signal, endedAt: Date.now(), leftGroup: hasGroup(child) }));
  // Output can still arrive after exit; close follows the last of it.
  child.on("close", () => {
    children.delete(id);
    post({ type: "close", id });
  });
  child.stdio?.forEach((stream, fd) => {
    if (!stream) return;
    stream.on("error", (error) => post({ type: "stream-error", id, fd, error: serialize(error) }));
    if (fd === 0) return;
    // Cloning a Buffer copies its whole backing store; copy the bytes once and transfer them.
    stream.on("data", (chunk) => {
      const data = new Uint8Array(chunk);
      post({ type: "data", id, fd, data }, [data.buffer]);
    });
    stream.on("end", () => post({ type: "eof", id, fd }));
  });
};
parentPort.on("message", (request) => {
  const { id } = request;
  if (request.type === "spawn") {
    start(request);
    afterPoll(() => post({ type: "over" }));
    return;
  }
  if (request.type === "sync") {
    afterPoll(() => post({ type: "synced", id }));
    return;
  }
  const child = children.get(id);
  if (child === undefined) {
    if (request.type === "write") post({ type: "written", id, fd: request.fd, error: { message: "write after exit", code: "EPIPE" } });
    if (request.type === "end") post({ type: "finished", id, fd: request.fd });
    return;
  }
  const stream = child.stdio?.[request.fd];
  switch (request.type) {
    case "write":
      if (!stream || stream.destroyed) {
        post({ type: "written", id, fd: request.fd, error: { message: "write after end", code: "EPIPE" } });
        return;
      }
      try {
        stream.write(request.data, (error) => post({ type: "written", id, fd: request.fd, error: error ? serialize(error) : undefined }));
      } catch (error) {
        post({ type: "written", id, fd: request.fd, error: serialize(error) });
      }
      return;
    case "end":
      if (!stream || stream.destroyed || stream.writableFinished) post({ type: "finished", id, fd: request.fd });
      else stream.end(() => post({ type: "finished", id, fd: request.fd }));
      return;
    case "flow":
      if (request.paused) stream?.pause();
      else stream?.resume();
      return;
    case "destroy":
      stream?.destroy();
      return;
    case "kill":
      try {
        child.kill(request.signal);
      } catch {}
      return;
  }
});
`;

const toError = (serialized: SerializedError) =>
  Object.assign(new Error(serialized.message), serialized);

const toBuffer = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

const hungError = () => new Error("The process launcher thread hangs in a process start.");

const brokenPipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });

/** As a Node pipe at EOF: read(0) ends an empty stream even while a 'readable' listener holds it. */
const endOutput = (stream: NodeStream.Readable) => {
  stream.push(null);
  stream.read(0);
};

/** What Node's spawn reports for its kill on abort. */
const abortError = (cause: unknown) =>
  Object.assign(new Error("The operation was aborted", { cause }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });

class WorkerChild
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  pid: number | undefined;
  treeRoot: WindowsProcessTreeRoot | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** Unknown for a child whose worker is lost. Nobody reaps that one, so its number stays its own. */
  leftGroup: boolean | undefined;
  stdin: NodeStream.Writable | null = null;
  stdout: NodeStream.Readable | null = null;
  stderr: NodeStream.Readable | null = null;
  readonly stdio: Array<NodeStream.Readable | NodeStream.Writable | null | undefined> = [];
  referenced = true;
  killed = false;
  spawned = false;
  exited = false;
  stopTreeOnKill = false;
  isTreeStop = false;
  /** The job that holds all it started. Once that is stopped, nothing is left to end. */
  job: WindowsJob | undefined;
  /** Its end was asked for, which a launcher that hangs cannot bring about. */
  stopping = false;
  #treeStopping: { close?: () => void } | undefined;
  readonly #writes = new Map<number, Array<(error?: Error | null) => void>>();
  readonly #finals = new Map<number, (error?: Error | null) => void>();
  readonly #paused = new Set<number>();
  #abandoned = false;
  #abortListener: Disposable | undefined;
  /** An abort whose kill went out before the start was reported; Node reports it after the start. */
  #abortedBeforeStart: { readonly reason: unknown } | undefined;
  readonly #signal: AbortSignal | undefined;
  readonly #killSignal: NodeJS.Signals | number;
  // The kill goes out before abort() returns, as with Node's own spawn. Until the start is reported
  // it acts as an abort that came before Node's spawn: the start is reported first, or a failed
  // launch alone, as the worker cannot know the outcome sooner.
  readonly #abort = () => {
    const reason = this.#signal?.reason;
    if (!this.kill(this.#killSignal)) return;
    if (this.spawned) this.emit("error", abortError(reason));
    else this.#abortedBeforeStart = { reason };
  };
  // Node's flushStdio: once a child exits, its output flows, unless a 'readable' listener holds it.
  readonly #flushOutput = () => {
    for (const stream of this.#outputs()) {
      if (stream.readable) stream.resume();
    }
  };

  readonly pool: SpawnWorkerPool;
  readonly id: number;
  /** The launcher that owns this child, from the moment its start begins. */
  worker: SpawnWorker | undefined;
  /** Requests made before that. */
  readonly #unsent: Array<Parameters<SpawnWorker["post"]>> = [];
  /** Ends once its launcher, silent while it is inside a start, has told all it knew by now. */
  readonly hear = Effect.suspend(() => this.worker?.hear ?? Effect.void);

  constructor(
    pool: SpawnWorkerPool,
    id: number,
    stdio: ReadonlyArray<unknown>,
    signal: AbortSignal | undefined,
    killSignal: NodeJS.Signals | number,
  ) {
    super();
    this.pool = pool;
    this.id = id;
    this.#signal = signal;
    this.#killSignal = killSignal;
    stdio.forEach((option, fd) => {
      if (option !== "pipe" && option !== "overlapped") return;
      const stream = this.#relay(fd);
      this.stdio[fd] = stream;
      if (fd === 0) this.stdin = stream as NodeStream.Writable;
      else if (fd === 1) this.stdout = stream as NodeStream.Readable;
      else if (fd === 2) this.stderr = stream as NodeStream.Readable;
    });
    // An AbortSignal cannot cross to the worker, so this thread kills on abort as Node's spawn
    // does. Its state is read only here, before the launch is sent, so nothing after the send can
    // throw; the listener runs even when another one stops the event.
    if (signal?.aborted) process.nextTick(this.#abort);
    else if (signal !== undefined)
      this.#abortListener = NodeEvents.EventEmitter.addAbortListener(signal, this.#abort);
  }

  launch(worker: SpawnWorker, launch: ToWorker): void {
    this.worker = worker;
    worker.post(launch);
    for (const request of this.#unsent.splice(0)) worker.post(...request);
  }

  #post(...request: Parameters<SpawnWorker["post"]>): void {
    if (this.worker === undefined) this.#unsent.push(request);
    else this.worker.post(...request);
  }

  started(): void {
    this.emit("spawn");
    const aborted = this.#abortedBeforeStart;
    this.#abortedBeforeStart = undefined;
    if (aborted !== undefined) this.emit("error", abortError(aborted.reason));
  }

  /** Node reports a failed launch's errno as its exit code, and it was killed by nothing. */
  failed(error: Error): void {
    this.exited = true;
    this.killed = false;
    this.#abortedBeforeStart = undefined;
    this.exitCode = "errno" in error && typeof error.errno === "number" ? error.errno : null;
    this.emit("error", error);
    process.nextTick(this.#flushOutput);
  }

  /** Nothing more comes for this child; Node reports its close once every output has ended. */
  closed(): void {
    if (this.#treeStopping !== undefined) {
      this.#treeStopping.close = () => this.#emitClose();
      return;
    }
    this.#emitClose();
  }

  #emitClose(): void {
    // Only 'end' and 'close' listeners, so an error after this close stays the caller's, as in Node.
    const open = this.#outputs().filter((stream) => !stream.readableEnded && !stream.destroyed);
    let remaining = open.length + 1;
    const settle = () => {
      remaining--;
      if (remaining === 0) this.emit("close", this.exitCode, this.signalCode);
    };
    for (const stream of open) {
      const done = () => {
        stream.off("end", done).off("close", done);
        settle();
      };
      stream.on("end", done).on("close", done);
    }
    settle();
  }

  #outputs(): Array<NodeStream.Readable> {
    return this.stdio.filter((stream) => stream instanceof NodeStream.Readable);
  }

  #detachSignal(): void {
    this.#abortListener?.[Symbol.dispose]();
    this.#abortListener = undefined;
  }

  #relay(fd: number): NodeStream.Readable | NodeStream.Writable {
    const read = () => {
      if (this.#paused.delete(fd)) this.#post({ type: "flow", id: this.id, fd, paused: false });
    };
    const write = (
      chunk: Buffer,
      _encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ) => {
      if (this.#unreachable()) {
        callback(brokenPipe());
        return;
      }
      const pending = this.#writes.get(fd) ?? [];
      pending.push(callback);
      this.#writes.set(fd, pending);
      const data = new Uint8Array(chunk);
      this.#post({ type: "write", id: this.id, fd, data }, [data.buffer]);
    };
    const final = (callback: (error?: Error | null) => void) => {
      if (this.#unreachable()) {
        callback(brokenPipe());
        return;
      }
      this.#finals.set(fd, callback);
      this.#post({ type: "end", id: this.id, fd });
    };
    // A caller that destroys its end closes the child pipe, as it would with a real pipe. After the
    // exit too: a descendant can hold the pipe open, and the child closes only once it is shut.
    const destroy = (error: Error | null, callback: (error?: Error | null) => void) => {
      if (!this.#abandoned) this.#post({ type: "destroy", id: this.id, fd });
      callback(error);
    };
    if (fd === 0) return new NodeStream.Writable({ write, final, destroy });
    if (fd <= 2) return new NodeStream.Readable({ read, destroy });
    return new NodeStream.Duplex({ read, write, final, destroy, allowHalfOpen: true });
  }

  /** No reply for this child can arrive, so a request sent now would never settle. */
  #unreachable(): boolean {
    return this.#abandoned || this.worker?.closed === true;
  }

  onData(fd: number, data: Uint8Array): void {
    const stream = this.stdio[fd];
    if (!stream || !("push" in stream)) return;
    if (!stream.push(toBuffer(data)) && !this.#paused.has(fd)) {
      this.#paused.add(fd);
      this.#post({ type: "flow", id: this.id, fd, paused: true });
    }
  }

  onEof(fd: number): void {
    const stream = this.stdio[fd];
    if (stream && "push" in stream) endOutput(stream);
  }

  onFinished(fd: number): void {
    const callback = this.#finals.get(fd);
    this.#finals.delete(fd);
    callback?.();
  }

  onWritten(fd: number, error: SerializedError | undefined): void {
    const callback = this.#writes.get(fd)?.shift();
    callback?.(error === undefined ? null : toError(error));
  }

  onStreamError(fd: number, error: SerializedError): void {
    this.stdio[fd]?.destroy(toError(error));
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    // A closed launcher drops the request, so nothing would be signalled.
    if (this.exited || this.#unreachable()) return false;
    this.killed = true;
    this.#post({ type: "kill", id: this.id, signal });
    if (signal === 0) return true;
    this.stopping = true;
    // Only its launcher can end the child by its handle, but a stopped job left nothing to end.
    if (this.job?.stopped || this.worker?.hangs) this.worker?.lose(this, hungError());
    return true;
  }

  ref(): void {
    this.referenced = true;
    this.worker?.syncRef();
  }

  unref(): void {
    this.referenced = false;
    this.worker?.syncRef();
  }

  exit(
    code: number | null,
    signal: NodeJS.Signals | null,
    endedAt?: number,
    leftGroup?: boolean,
  ): void {
    if (this.exited) return;
    this.exited = true;
    this.leftGroup = leftGroup;
    this.exitCode = code;
    this.signalCode = signal;
    this.#detachSignal();
    // Node destroys stdin on exit; the Effect sink may already have removed its error listener.
    this.stdin?.on("error", () => {});
    this.stdin?.destroy();
    const root = this.treeRoot;
    if (root !== undefined && endedAt !== undefined) {
      // After the native exit the walk may stop descendants, but must never reopen the leader.
      const ended = { ...root, ended: endedAt };
      this.treeRoot = ended;
      if (this.stopping && this.stopTreeOnKill) {
        const stopping: { close?: () => void } = {};
        this.#treeStopping = stopping;
        this.pool.killTree(ended, () => {
          this.#treeStopping = undefined;
          this.emit("exit", code, signal);
          stopping.close?.();
        });
        process.nextTick(this.#flushOutput);
        return;
      }
    }
    this.emit("exit", code, signal);
    process.nextTick(this.#flushOutput);
  }

  /** Nothing more reaches this child's process: end output so readers finish, and fail waiting writes. */
  abandon(): void {
    // First, so a write or end that a failure callback below makes is refused, not lost.
    this.#abandoned = true;
    // A launch that failed never exits, and a long-lived signal would keep this child.
    this.#detachSignal();
    // Not destroy(error): Effect leaves an unread stderr's pipe without an error listener.
    for (const stream of this.stdio) {
      if (stream && "push" in stream && !stream.readableEnded) endOutput(stream);
      else if (stream && !("push" in stream)) stream.destroy();
    }
    const waiting = [...[...this.#writes.values()].flat(), ...this.#finals.values()];
    this.#writes.clear();
    this.#finals.clear();
    for (const callback of waiting) callback(brokenPipe());
  }
}

class SpawnWorker {
  readonly worker: NodeWorkerThreads.Worker;
  readonly children = new Map<number, WorkerChild>();
  readonly pool: SpawnWorkerPool;
  /**
   * Requests it has not answered, so it may not have read what was sent before them either, each
   * with the caller that still waits for the answer.
   */
  readonly #syncs = new Map<number, (() => void) | undefined>();
  #lastSync = 0;
  /** Ends once it has told all it knew of its children by now, or can tell no more. */
  readonly hear = Effect.callback<void>((resume) => {
    if (this.closed || this.hangs) return resume(Effect.void);
    const id = this.#sync(() => resume(Effect.void));
    return Effect.sync(() => this.#takeWaiter(id));
  });
  #failure: Error | undefined;
  /** The turn of the start this worker is inside. */
  starting: BeginStart | undefined;
  /** It did not come back from a start in time, so another worker takes the launches. */
  replaced = false;
  closed = false;

  constructor(pool: SpawnWorkerPool) {
    this.pool = pool;
    this.worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
    this.worker.on("message", (message: FromWorker) => this.onMessage(message));
    this.worker.on("error", (error) => {
      this.#failure = error;
    });
    // Node emits exit last, after any spawn or exit messages that carry a child's identity.
    this.worker.on("exit", () =>
      this.fail(this.#failure ?? new Error("The process launcher thread exited.")),
    );
    this.worker.unref();
  }

  post(message: ToWorker, transfer?: ReadonlyArray<ArrayBuffer>): void {
    if (!this.closed) this.worker.postMessage(message, transfer);
  }

  /** Whether nothing is lost when it ends now. */
  get idle(): boolean {
    return this.children.size === 0 && this.starting === undefined && this.#syncs.size === 0;
  }

  /** Whether it is still inside a start that it was given up for. */
  get hangs(): boolean {
    return this.replaced && this.starting !== undefined;
  }

  start(child: WorkerChild, launch: ToWorker, turn: BeginStart): void {
    this.starting = turn;
    this.children.set(child.id, child);
    this.syncRef();
    child.launch(this, launch);
  }

  /** Nothing can end a thread that hangs in a start. If it comes back, it ends the late child. */
  hang(starting: WorkerChild): void {
    this.replaced = true;
    this.pool.workers.delete(this);
    this.post({ type: "kill", id: starting.id, signal: "SIGKILL" });
    for (const child of this.children.values()) {
      if (child === starting || child.stopping) this.lose(child, hungError());
    }
    this.#endWaits();
  }

  #sync(told?: () => void): number {
    const id = ++this.#lastSync;
    this.#syncs.set(id, told);
    this.post({ type: "sync", id });
    return id;
  }

  /** The caller that waits for an answer, which stays owed. */
  #takeWaiter(id: number): (() => void) | undefined {
    const told = this.#syncs.get(id);
    if (told !== undefined) this.#syncs.set(id, undefined);
    return told;
  }

  /** Lets go of all who wait to hear from it. */
  #endWaits(): void {
    for (const id of this.#syncs.keys()) this.#takeWaiter(id)?.();
  }

  syncRef(): void {
    if (this.closed) return;
    // An unref() made while the launch is in flight takes effect once the start is reported.
    const referenced = [...this.children.values()].some(
      (child) => child.referenced || !(child.spawned || child.exited),
    );
    if (referenced) this.worker.ref();
    else this.worker.unref();
  }

  onMessage(message: FromWorker): void {
    if (message.type === "over") {
      this.#endTurn();
      this.pool.release(this);
      return;
    }
    if (message.type === "synced") {
      this.#syncs.get(message.id)?.();
      this.#syncs.delete(message.id);
      this.pool.release(this);
      return;
    }
    const child = this.children.get(message.id);
    if (child === undefined) return;
    switch (message.type) {
      case "spawn":
        child.spawned = true;
        this.syncRef();
        child.pid = message.pid;
        if (message.pid !== undefined) {
          const created = { from: message.createdFrom, to: message.createdTo };
          child.treeRoot = { pid: message.pid, since: created.from, created, ended: "running" };
        }
        child.started();
        break;
      case "error":
        if (child.spawned) {
          child.emit("error", toError(message.error));
          break;
        }
        // Node reports a failed launch before it fails the writes waiting on the child, and its
        // close after both; the worker's close releases the child.
        child.failed(toError(message.error));
        child.abandon();
        break;
      case "data":
        child.onData(message.fd, message.data);
        break;
      case "written":
        child.onWritten(message.fd, message.error);
        break;
      case "eof":
        child.onEof(message.fd);
        break;
      case "finished":
        child.onFinished(message.fd);
        break;
      case "stream-error":
        child.onStreamError(message.fd, message.error);
        break;
      case "exit":
        child.exit(message.code, message.signal, message.endedAt, message.leftGroup);
        break;
      case "close":
        child.closed();
        this.release(child);
        break;
    }
  }

  release(child: WorkerChild): void {
    this.children.delete(child.id);
    // Replies to requests it sent meanwhile would find no child.
    child.abandon();
    this.syncRef();
    this.pool.release(this);
  }

  #endTurn(): void {
    const turn = this.starting;
    this.starting = undefined;
    if (turn !== undefined) this.pool.turns.end(turn);
  }

  /** Ends a child here, with the close the worker would send, as nothing more comes from there. */
  lose(child: WorkerChild, error: Error): void {
    if (!this.children.delete(child.id)) return;
    this.syncRef();
    // Keeps the worker, which may own no other child, until it has read the kill sent ahead of this.
    this.#sync();
    const end = () => {
      child.abandon();
      child.closed();
    };
    if (child.exited) {
      end();
      return;
    }
    if (!child.spawned) {
      child.failed(error);
      end();
      return;
    }
    // Only the worker can signal the child by its handle, so try to end the whole tree before
    // reporting the exit.
    const finish = () => {
      child.exit(null, "SIGKILL");
      end();
    };
    if (child.treeRoot === undefined || child.isTreeStop || child.job?.stopped) finish();
    else this.pool.killTree(child.treeRoot, finish);
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.close();
    for (const child of this.children.values()) this.lose(child, error);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pool.workers.delete(this);
    this.#endTurn();
    this.#endWaits();
    void this.worker.terminate();
  }
}

class SpawnWorkerPool {
  /** The workers that take launches. */
  readonly workers = new Set<SpawnWorker>();
  readonly platform: NodeJS.Platform;
  readonly turns: StartTurns;
  readonly #runFork: (effect: Effect.Effect<void>) => unknown;
  #nextId = 0;
  #closed = false;

  constructor(
    platform: NodeJS.Platform,
    runFork: (effect: Effect.Effect<void>) => unknown = Effect.runFork,
  ) {
    this.platform = platform;
    this.turns = platform === "win32" ? windowsStartTurns : new StartTurns(MAX_STARTS_AT_ONCE);
    this.#runFork = runFork;
  }

  /** A tree stop failed, so processes it was ending may still run. */
  report(error: Error): void {
    this.#runFork(Effect.logError("Could not end a child process tree", error));
  }

  readonly spawn = (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => {
    // All that can throw comes first, so a call that throws starts nothing.
    const io = options.stdio;
    const stdio =
      typeof io === "string" || io === undefined ? [io ?? "pipe", io ?? "pipe", io ?? "pipe"] : io;
    const { signal, ...rest } = options;
    const id = ++this.#nextId;
    const launch = structuredClone<ToWorker>({
      type: "spawn",
      id,
      command,
      args: [...args],
      options: {
        ...rest,
        cwd: rest.cwd instanceof URL ? NodeURL.fileURLToPath(rest.cwd) : rest.cwd,
        stdio,
        // A worker's process.env is a copy from when it started; children get the server's current one.
        env: rest.env ?? { ...process.env },
      },
    });
    const child = new WorkerChild(this, id, stdio, signal, rest.killSignal ?? "SIGTERM");
    const turn: BeginStart = () => {
      let worker: SpawnWorker;
      try {
        worker = this.#idleWorker();
      } catch (error) {
        // The system refused a thread. As in Node, a failed launch is heard after this call.
        process.nextTick(() => {
          child.failed(error instanceof Error ? error : new Error(String(error)));
          child.abandon();
          child.closed();
        });
        return undefined;
      }
      worker.start(child, launch, turn);
      return () => worker.hang(child);
    };
    this.turns.take(turn);
    return child;
  };

  killTree(root: WindowsProcessTreeRoot, done: () => void): void {
    if (this.platform !== "win32") {
      try {
        process.kill(root.pid, "SIGKILL");
      } catch {}
      done();
      return;
    }
    let settled = false;
    let deadline: Fiber.Fiber<void> | undefined;
    // Once the leader's handle is gone, only the walk may signal processes.
    const finish = (failure?: string) => {
      if (settled) return;
      settled = true;
      deadline?.interruptUnsafe();
      if (failure !== undefined) {
        this.report(new Error(`Could not stop the process tree of ${root.pid}: ${failure}`));
      }
      done();
    };
    if (root.created === "unknown") {
      finish("Process creation time is unavailable");
      return;
    }
    const stop = this.spawn(windowsPowerShellPath(process.env), windowsStopTreeArgs(root), {
      stdio: "ignore",
      windowsHide: true,
    });
    stop.isTreeStop = true;
    stop
      .on("spawn", () => {
        const expire = Effect.sync(() => {
          finish("PowerShell did not finish within 30 s");
          stop.kill("SIGKILL");
          stop.unref();
        });
        deadline = Effect.runFork(Effect.andThen(sleepOutsideStarts(STOP_LIMIT), expire));
      })
      .on("error", (error: Error) => finish(error.message))
      .on("exit", (code: number | null, signal: NodeJS.Signals | null) =>
        finish(code === 0 ? undefined : `PowerShell exited ${code ?? signal}`),
      );
  }

  #idleWorker(): SpawnWorker {
    for (const worker of this.workers) if (worker.starting === undefined) return worker;
    const worker = new SpawnWorker(this);
    this.workers.add(worker);
    return worker;
  }

  release(worker: SpawnWorker): void {
    if (!worker.idle) return;
    const idle = [...this.workers].filter((other) => other.idle);
    if (this.#closed || worker.replaced || idle.length > MAX_IDLE_WORKERS) worker.close();
  }

  /**
   * Keeps no idle launcher from now on. A launcher with children ends after its last one closes,
   * so a child whose scope outlives the pool can still be written to, stopped and seen to exit.
   */
  close(): void {
    this.#closed = true;
    for (const worker of this.workers) this.release(worker);
  }
}

let sharedPool: SpawnWorkerPool | undefined;

/** A piped `child_process.spawn` for Windows launches outside Effect's spawner. */
export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio"> & {
    /** Disable this when the caller owns tree cleanup for every exit. */
    readonly stopTreeOnKill?: boolean;
  },
) => {
  const { stopTreeOnKill = true, ...spawnOptions } = options;
  const child = (sharedPool ??= new SpawnWorkerPool("win32")).spawn(command, args, {
    ...spawnOptions,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stopTreeOnKill = stopTreeOnKill && HostProcess.Platform.defaultValue() === "win32";
  return child as WorkerChild & {
    readonly stdin: NodeStream.Writable;
    readonly stdout: NodeStream.Readable;
    readonly stderr: NodeStream.Readable;
  };
};

/** A handle whose waits have a process deadline around them run `hear` before it expires. */
const hearing = (handle: ChildProcessSpawner.ChildProcessHandle, hear: Effect.Effect<void>) => {
  const wait = waitForWorker(hear);
  const work = <A, E>(self: Effect.Effect<A, E>) => whileHearing(hear, self);
  const output = <A, E>(self: Stream.Stream<A, E>) => Stream.unwrap(Effect.as(wait, self));
  const input = <A, In, L, E>(self: Sink.Sink<A, In, L, E>) => Sink.unwrap(Effect.as(wait, self));
  return ChildProcessSpawner.makeHandle({
    ...handle,
    exitCode: work(handle.exitCode),
    kill: (options) => work(handle.kill(options)),
    stdin: input(handle.stdin),
    stdout: output(handle.stdout),
    stderr: output(handle.stderr),
    all: output(handle.all),
    getInputFd: (fd) => input(handle.getInputFd(fd)),
    getOutputFd: (fd) => output(handle.getOutputFd(fd)),
  });
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const pool = yield* Effect.acquireRelease(
      Effect.sync(() => new SpawnWorkerPool(platform, runFork)),
      (pool) => Effect.sync(() => pool.close()),
    );
    // One spawner per command, as Effect's does not tell which launch belongs to which.
    const make = Effect.map(Effect.context<FileSystem.FileSystem | Path.Path>(), (services) =>
      ChildProcessSpawner.make(
        Effect.fnUntraced(function* (command) {
          const { hear, launch } = yield* processLaunches;
          const native = NodeChildProcessSpawner.layerWithSpawn((file, args, options) =>
            launch(() => {
              const child = pool.spawn(file, args, options);
              child.job = windowsJobOf(command);
              return child;
            }),
          );
          const { spawn } = yield* Effect.provide(
            ChildProcessSpawner.ChildProcessSpawner,
            Layer.provide(native, Layer.succeedContext(services)),
          );
          // Effect's spawner ends the agent with its scope, and waits for the exit there.
          const handle = yield* launchInOwnScope(spawn(command), (close) =>
            whileHearing(hear, close),
          );
          return hearing(handle, hear);
        }),
      ),
    );
    return Layer.effect(ChildProcessSpawner.ChildProcessSpawner, make);
  }),
);

/** Workers on Windows, and on Linux where `NonBlockingSpawner` has no GNU `env -C` to use. */
export const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return layer;
    if (platform === "linux" && !(yield* Effect.promise(supportsEnvChdir))) return layer;
    return NodeChildProcessSpawner.layer;
  }),
);

/** @internal Exported for tests. */
export const __testing = { SpawnWorkerPool };
