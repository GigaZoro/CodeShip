// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - the launcher loads only Node builtins so it starts in milliseconds.
import * as NodeChildProcess from "node:child_process";
import type * as NodeNet from "node:net";

export interface LauncherSpawnRequest {
  readonly type: "spawn";
  readonly id: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: NodeChildProcess.SpawnOptions;
}

/**
 * `ping` asks for an `alive`. `exits-read` tells that the last `exits` was read, so that what those
 * commands left behind is the server's to end. `stop` ends the launcher and every command it runs.
 */
export interface LauncherSignal {
  readonly type: "ping" | "exits-read" | "stop";
}

type LauncherRequest = LauncherSpawnRequest | LauncherSignal;

export interface LauncherError {
  readonly message: string;
  readonly code?: string | undefined;
  readonly errno?: number | undefined;
  readonly syscall?: string | undefined;
  readonly path?: string | undefined;
}

interface LauncherExit {
  readonly id: number;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Others were left in its process group, looked up before its number could be another's. */
  readonly leftGroup: boolean;
}

/**
 * Per child, in order: `pid`, `stdio` per piped fd (carrying its socket), `spawn`, then its part of
 * an `exits`; or `error`.
 */
export type LauncherEvent =
  | { readonly type: "ready" | "alive" }
  | { readonly type: "pid"; readonly id: number; readonly pid: number }
  | { readonly type: "stdio"; readonly id: number; readonly fd: number }
  | { readonly type: "spawn"; readonly id: number }
  | { readonly type: "exits"; readonly exits: ReadonlyArray<LauncherExit> }
  | { readonly type: "error"; readonly id: number; readonly error: LauncherError };

const SERVER_CHECK_MS = 200;
// Some 5 KB, of the 200 KB or 170 messages that a channel holds.
const EXITS_PER_MESSAGE = 100;

// Leaves out spawnargs; the server's spawner redacts its own copy.
const toLauncherError = (cause: unknown): LauncherError => {
  const error = cause as Partial<NodeJS.ErrnoException> | undefined;
  return {
    message: typeof error?.message === "string" ? error.message : String(cause),
    code: error?.code,
    errno: error?.errno,
    syscall: error?.syscall,
    path: error?.path,
  };
};

// Child stdio has no public paused option; this is what net's pauseOnCreate does.
const stopReading = (socket: NodeNet.Socket) =>
  (socket as unknown as { _handle?: { readStop?: () => void } | null })._handle?.readStop?.();

/**
 * Signals the process group that a command leads, whether it was started as its leader or made the
 * group itself. Tells whether there is such a group with anybody in it.
 */
export const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    // oxlint-disable-next-line t3code/no-raw-process-group-signal -- only for a command that is not known to have ended, or that left others behind, who hold the number of its group
    return process.kill(-pid, signal);
  } catch (error) {
    // EPERM: there is somebody, whom this process may not signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// Bundled import.meta.main is always true; importing this module must have no side effects.
export function runProcessLauncher(): void {
  const channel = process.send?.bind(process);
  if (!channel) {
    process.stderr.write("The process launcher is started by the T3 server.\n");
    process.exitCode = 1;
    return;
  }
  // Those that run, and those that ended but left others in their process group, until the server has
  // read of that end: before then, only this process may know of the group.
  const children = new Map<number, NodeChildProcess.ChildProcess>();

  // Group signals target the server; this process exits when the server's channel closes.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
  const stop = () => {
    for (const child of children.values()) {
      // Before its group, which it may be about to make.
      child.kill("SIGKILL");
      signalGroup(child.pid!, "SIGKILL");
    }
    process.exit(0);
  };
  process.on("disconnect", stop);
  // A server that misses an event would wait for it, so it gets the end of the channel instead.
  const send = (event: LauncherEvent, sent?: () => void) =>
    channel(event, undefined, undefined, (error) => {
      if (error) stop();
      sent?.();
    });

  // One message at a time, so that a server that reads nothing leaves room for a command's pid: one
  // that does not fit waits in this process, and is lost if it dies.
  const exits: Array<LauncherExit> = [];
  let unread: ReadonlyArray<LauncherExit> = [];
  const reportExits = () => {
    for (const { id } of unread) children.delete(id);
    unread = exits.splice(0, EXITS_PER_MESSAGE);
    if (unread.length > 0) send({ type: "exits", exits: unread });
  };

  const start = ({ id, command, args, options }: LauncherSpawnRequest) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(command, [...args], options);
    } catch (cause) {
      send({ type: "error", id, error: toLauncherError(cause) });
      return;
    }
    child.on("error", (cause) => {
      // A running one has an error only when it may not be signalled, once the server is gone.
      if (child.pid !== undefined) return;
      send({ type: "error", id, error: toLauncherError(cause) });
    });
    // Its error says why, later. One that failed for want of descriptors has no stdio at all.
    const { pid } = child;
    if (pid === undefined) return;
    children.set(id, child);
    // Before all else: once it is written, the server can end the child if this process dies.
    send({ type: "pid", id, pid });
    const stdio = child.stdio.map((socket) => socket as NodeNet.Socket | null);
    // The server reads and writes these pipes itself, so no byte may be consumed here.
    for (const socket of stdio) if (socket) stopReading(socket);
    // Node flushes and destroys a child's stdio at exit, even while a socket waits to be sent.
    child.stdin = null;
    child.stdout = null;
    child.stderr = null;
    child.stdio.fill(null);
    stdio.forEach((socket, fd) => {
      // One that is not sent fails this command alone: `spawn` shows the server that it is missing.
      if (socket)
        channel({ type: "stdio", id, fd } satisfies LauncherEvent, socket, undefined, () => {});
    });
    // Node holds back all it sends behind a pipe until the server has taken that pipe. It holds back
    // "disconnect" as well, for good once the server is gone.
    const serverCheck = setInterval(() => {
      if (!process.connected) stop();
    }, SERVER_CHECK_MS);
    send({ type: "spawn", id }, () => clearInterval(serverCheck));
    child.once("exit", (code, signal) => {
      const leftGroup = signalGroup(pid, 0);
      if (!leftGroup) children.delete(id);
      exits.push({ id, code, signal, leftGroup });
      if (unread.length === 0) reportExits();
    });
  };

  process.on("message", (request: LauncherRequest) => {
    switch (request.type) {
      case "spawn":
        start(request);
        break;
      case "ping":
        send({ type: "alive" });
        break;
      case "exits-read":
        reportExits();
        break;
      case "stop":
        stop();
    }
  });
  send({ type: "ready" });
}
