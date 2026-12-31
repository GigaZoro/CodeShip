// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - IPC and timer callbacks implement the spawner boundary, as in the native spawner.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { beforeStart } from "@t3tools/shared/protectedStart";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";
import {
  type LauncherEvent,
  type LauncherSignal,
  type LauncherSpawnRequest,
  signalGroup,
} from "./processLauncherWorker.ts";

// A launcher that is silent at two checks in a row is treated as hung. A healthy one never is.
export const CHECK_INTERVAL = "5 seconds";
// A healthy launcher ends in milliseconds. Short, as whoever stops the server waits too.
const STOP_TIMEOUT = "2 seconds";
const NOT_HANDED_OVER = "The process launcher did not hand over the command.";

/**
 * Exposes the active Linux process-launcher helper PID so callers such as port discovery can
 * recognize direct children spawned through the helper instead of directly from the server.
 */
export class ProcessLauncher extends Context.Reference<{
  readonly currentPid: Effect.Effect<number | undefined>;
}>("t3/process/ProcessLauncher", {
  defaultValue: () => ({ currentPid: Effect.undefined }),
}) {}

/**
 * Provide `true` to start a command that is then left running with `unref`. The launcher ends each
 * command it runs when the server ends, so the server starts such a command itself.
 */
export const OutlivesServer = Context.Reference<boolean>(
  "t3/process/ProcessLauncher/OutlivesServer",
  { defaultValue: () => false },
);

type StartProcess = Parameters<typeof NodeChildProcessSpawner.layerWithSpawn>[0];

/** A child of the launcher, presented to the native spawner as a Node ChildProcess. */
class HostedChild
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  leftGroup = false;
  stdin: NodeStream.Writable | null = null;
  stdout: NodeStream.Readable | null = null;
  stderr: NodeStream.Readable | null = null;
  readonly stdio: Array<NodeStream.Readable | NodeStream.Writable | null | undefined> = [];
  /** Its pipes are handed over and the native spawner owns it. */
  started = false;
  /** Its launcher has no more to say: its spawn failed, it exited or its launcher is gone. */
  settled = false;
  private isEnded = false;
  /** The fds requested as pipes, each of which must arrive before the child counts as started. */
  readonly pipes: ReadonlyArray<number>;
  /**
   * It starts as the leader of a process group. Otherwise it starts in the server's, as its launcher
   * does, and may still make a group of its own.
   */
  readonly leadsGroup: boolean;

  constructor({ stdio, detached = false }: NodeChildProcess.SpawnOptions) {
    super();
    this.pipes = stdioModes(stdio).flatMap((mode, fd) => (isPipe(mode) ? [fd] : []));
    this.leadsGroup = detached;
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.pid === undefined || this.exitCode !== null || this.signalCode !== null) return false;
    try {
      process.kill(this.pid, signal);
      return true;
    } catch (error) {
      // ESRCH: it has ended, which its launcher is about to tell.
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  // Part of the native spawner's interface, for `unref` alone, which `refuseUnref` replaces.
  ref(): void {}
  unref(): void {}

  /**
   * Ends the child when its launcher cannot, as the launcher would have. Of one whose `exit` the
   * launcher told, that is whom it left behind: without them, its pid may be another's.
   */
  end(exit?: { readonly leftGroup: boolean }): void {
    // Once, as its pid may be another's after that.
    if (this.pid === undefined || this.isEnded) return;
    this.isEnded = true;
    // Before its group, which it may be about to make.
    if (exit === undefined && !this.leadsGroup) this.kill("SIGKILL");
    if (exit?.leftGroup !== false) signalGroup(this.pid, "SIGKILL");
  }

  fail(error: Error): void {
    this.settled = true;
    for (const stream of this.stdio) stream?.destroy();
    this.emit("error", error);
  }

  /** Without a word from its launcher, nothing is known of a group: `end` has dealt with it. */
  exit(code: number | null, signal: NodeJS.Signals | null, leftGroup = false): void {
    this.settled = true;
    this.leftGroup = leftGroup;
    this.exitCode = code;
    this.signalCode = signal;
    // Node destroys stdin at exit and drains output nobody reads, so pipes never hold a child.
    this.stdin?.destroy();
    this.emit("exit", code, signal);
    process.nextTick(() => {
      for (const stream of [this.stdout, this.stderr]) {
        if (
          stream &&
          stream.listenerCount("data") === 0 &&
          stream.listenerCount("readable") === 0
        ) {
          stream.resume();
        }
      }
    });
  }
}

const stdioModes = (stdio: NodeChildProcess.SpawnOptions["stdio"]) =>
  typeof stdio === "string" || stdio === undefined ? Array<typeof stdio>(3).fill(stdio) : stdio;

const isPipe = (mode: unknown) =>
  mode === undefined || mode === null || mode === "pipe" || mode === "overlapped";

// The launcher's own stdin and stdout are /dev/null, so only pipes and "ignore" mean the same there.
const isHostable = (stdio: NodeChildProcess.SpawnOptions["stdio"]) =>
  stdioModes(stdio).every((mode) => isPipe(mode) || mode === "ignore");

interface Launcher {
  readonly worker: NodeChildProcess.ChildProcess;
  /** The commands it was asked for and has not been seen to end. */
  readonly children: Map<number, HostedChild>;
  /** Done once it has started, or never will. */
  readonly ready: Deferred.Deferred<void>;
  /** Done once its channel is read to its end, so nothing it wrote about its commands is missed. */
  readonly ended: Deferred.Deferred<void>;
  /** Counts messages from the launcher, so a slow server is not mistaken for a hung launcher. */
  heard: number;
}

/** Keeps this process alive for a started launcher only while it has commands. */
const syncRef = (launcher: Launcher) => {
  if (launcher.children.values().some((child) => !child.settled)) {
    launcher.worker.channel?.ref();
  } else {
    launcher.worker.channel?.unref();
  }
};

/** The native `unref` would leave the command running only until the server ends. */
const refuseUnref = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  ChildProcessSpawner.makeHandle({
    ...handle,
    unref: Effect.fail(
      PlatformError.badArgument({
        module: "ProcessLauncher",
        method: "unref",
        description: "A command that is left running must be started with OutlivesServer",
      }),
    ),
  });

const launcherArguments = Effect.fn("ProcessLauncher.launcherArguments")(function* () {
  // A single executable has no sibling script, so it hosts the launcher as a hidden subcommand.
  if (yield* HostProcess.IsExecutable) return ["__process-launcher"];
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  return [
    ...(fromSource ? ["--experimental-strip-types"] : []),
    yield* path
      .fromFileUrl(
        new URL(fromSource ? "../process-launcher.ts" : "./process-launcher.mjs", import.meta.url),
      )
      .pipe(Effect.orDie),
  ];
});

/** Checks the folders that the look-up left to the native spawner. */
const checkCwds = (path: Path.Path, command: ChildProcess.Command) =>
  Effect.forEach(
    NodeChildProcessSpawner.flattenCommand(command).commands,
    ({ options: { cwd } }) =>
      cwd === undefined ? Effect.void : NonBlockingSpawner.checkCwd(path.resolve(cwd), cwd),
    { discard: true },
  );

// On Linux, libuv forks the whole server for every spawn and blocks the event loop while the
// kernel copies its page tables, so commands are launched by a small long-lived helper instead.
// The helper passes each child's pipes back, so the native spawner keeps all of its semantics.
const make = Effect.fn("ProcessLauncher.make")(function* () {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* HostProcess.Platform) !== "linux") {
    return Context.make(ChildProcessSpawner.ChildProcessSpawner, native).pipe(
      Context.add(ProcessLauncher, { currentPid: Effect.undefined }),
    );
  }

  const executablePath = yield* HostProcess.ExecutablePath;
  const args = yield* launcherArguments();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let current: Launcher | undefined;
  // With those replaced whose channel is not read to its end yet.
  const launchers = new Set<Launcher>();
  // A launcher that never starts will not start next time either; stop forking for it.
  let unavailable = false;
  let warned = false;
  let shutDown = false;
  let nextId = 0;

  /**
   * Gives the launcher no more commands and ends those it has. At once, as this server may be killed
   * next, but they are settled only when its channel has ended: until then, what it wrote about them
   * may still be unread.
   */
  const retire = (launcher: Launcher) => {
    if (current === launcher) current = undefined;
    if (!Deferred.isDoneUnsafe(launcher.ready)) unavailable = true;
    Deferred.doneUnsafe(launcher.ready, Exit.void);
    for (const child of launcher.children.values()) child.end();
  };

  const kill = (launcher: Launcher) => {
    retire(launcher);
    launcher.worker.kill("SIGKILL");
  };

  /** A launcher that misses a message would leave this server waiting for its answer. */
  const tell = (launcher: Launcher, request: LauncherSpawnRequest | LauncherSignal) =>
    void launcher.worker.send(request, (error) => {
      if (error) kill(launcher);
    });

  /** Ends the launcher's commands and reports them. One without a pid stays, to be ended once it has. */
  const settle = (launcher: Launcher, reason: string) => {
    retire(launcher);
    for (const [id, child] of launcher.children) {
      if (child.pid !== undefined) launcher.children.delete(id);
      if (child.settled) continue;
      if (child.started) child.exit(null, "SIGKILL");
      else child.fail(new Error(reason));
    }
    syncRef(launcher);
  };

  const onEvent = (
    launcher: Launcher,
    event: LauncherEvent,
    socket: NodeNet.Socket | undefined,
  ) => {
    launcher.heard++;
    switch (event.type) {
      case "ready":
        Deferred.doneUnsafe(launcher.ready, Exit.void);
        syncRef(launcher);
        return;
      case "alive":
        return;
      case "exits":
        for (const { id, code, signal, leftGroup } of event.exits) {
          const child = launcher.children.get(id);
          launcher.children.delete(id);
          if (child === undefined || child.settled) continue;
          if (child.started) {
            child.exit(code, signal, leftGroup);
            continue;
          }
          child.end({ leftGroup });
          child.fail(new Error(NOT_HANDED_OVER));
        }
        // Only now: from here on, the launcher no longer ends what these commands left behind.
        tell(launcher, { type: "exits-read" });
        syncRef(launcher);
        return;
    }
    const child = launcher.children.get(event.id);
    if (child === undefined) {
      socket?.destroy();
      return;
    }
    switch (event.type) {
      case "stdio":
        if (child.settled) socket?.destroy();
        else if (socket) {
          child.stdio[event.fd] = socket;
          // Each pipe is a socket that also reads, so a child that exits or closes its end resets
          // it, on any fd: held groups pass fd3 and fd4. The native spawner surfaces errors through
          // listeners of its own, but only once it has the pipes and only while it writes or reads;
          // this keeps an error outside that window from crashing the server.
          const fd = event.fd;
          socket.on("error", (error: NodeJS.ErrnoException) =>
            runFork(
              Effect.logDebug("process-launcher.pipe-error", {
                fd,
                code: error.code ?? null,
                message: error.message,
              }),
            ),
          );
          if (event.fd === 0) child.stdin = socket;
          else if (event.fd === 1) child.stdout = socket;
          else if (event.fd === 2) child.stderr = socket;
        }
        break;
      case "pid":
        child.pid = event.pid;
        if (child.settled) launcher.children.delete(event.id);
        // Its launcher was given up before this was read.
        if (current !== launcher) child.end();
        break;
      case "spawn":
        if (child.settled) break;
        // Without its pid nobody could end it, and a lost pipe would read as one that printed nothing.
        if (child.pid === undefined || child.pipes.some((fd) => child.stdio[fd] == null)) {
          child.end();
          child.fail(new Error(NOT_HANDED_OVER));
          break;
        }
        child.started = true;
        child.emit("spawn");
        break;
      case "error":
        launcher.children.delete(event.id);
        syncRef(launcher);
        if (!child.settled) child.fail(Object.assign(new Error(event.error.message), event.error));
        break;
    }
  };

  // Whoever waits for it to start, or for a command to start or end, waits for as long as it says
  // nothing. It is silent at two checks in a row: before the first, this server may have been too
  // busy to read an answer, or suspended, and it reads that between the two.
  const supervise = (launcher: Launcher, wasSilent = false) => {
    const { heard } = launcher;
    tell(launcher, { type: "ping" });
    setTimeout(() => {
      if (!launcher.worker.connected) return;
      const isSilent = launcher.heard === heard;
      if (!isSilent || !wasSilent) return supervise(launcher, isSilent);
      // Not once it has ended, as one stuck in the kernel does not yet.
      settle(launcher, "The process launcher did not respond.");
      kill(launcher);
    }, Duration.toMillis(CHECK_INTERVAL)).unref();
  };

  const launch = (): Launcher | undefined => {
    if (unavailable || shutDown) return undefined;
    if (current !== undefined) return current;
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    delete env.NODE_OPTIONS;
    // `node --watch` children would report their imports over the launcher's IPC channel.
    delete env.WATCH_REPORT_DEPENDENCIES;
    let worker: NodeChildProcess.ChildProcess;
    try {
      worker = NodeChildProcess.spawn(executablePath, args, {
        cwd: "/",
        env,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
    } catch {
      // Node throws some errnos, such as ENOMEM, instead of emitting "error".
      unavailable = true;
      return undefined;
    }
    const launcher: Launcher = {
      worker,
      children: new Map(),
      ready: Deferred.makeUnsafe(),
      ended: Deferred.makeUnsafe(),
      heard: 0,
    };
    worker.unref();
    worker.on("error", () => retire(launcher));
    // Node gives one it had no descriptors for no channel, so nothing would ever tell of its end.
    if (worker.channel === undefined) {
      retire(launcher);
      return undefined;
    }
    worker.on("message", (event: LauncherEvent, socket: NodeNet.Socket | undefined) =>
      onEvent(launcher, event, socket),
    );
    worker.once("exit", () => retire(launcher));
    worker.once("disconnect", () => {
      settle(launcher, "The process launcher exited.");
      launchers.delete(launcher);
      Deferred.doneUnsafe(launcher.ended, Exit.void);
    });
    launchers.add(launcher);
    supervise(launcher);
    current = launcher;
    return launcher;
  };

  /** Starts a command as the server's own child. A stopped server, which could not end it, does not. */
  const startItself: StartProcess = (command, commandArgs, options) => {
    if (!shutDown) return NodeChildProcess.spawn(command, [...commandArgs], options);
    const child = new HostedChild(options);
    process.nextTick(() => child.fail(new Error("The server stopped.")));
    return child;
  };

  // Decided here alone, as the launcher or the server may end while a command is looked up.
  const startHosted: StartProcess = (command, commandArgs, options) => {
    const launcher = isHostable(options.stdio) ? launch() : undefined;
    if (launcher === undefined) return startItself(command, commandArgs, options);
    const id = ++nextId;
    const child = new HostedChild(options);
    launcher.children.set(id, child);
    syncRef(launcher);
    tell(launcher, {
      type: "spawn",
      id,
      command,
      args: commandArgs,
      // The launcher runs in `/` with its own environment; children inherit the server's.
      options: { ...options, cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env },
    });
    return child;
  };

  const warnUnavailable = Effect.suspend(() => {
    if (!unavailable || warned || shutDown) return Effect.void;
    warned = true;
    return Effect.logWarning("The process launcher did not start; commands fork the server.");
  });

  // A command given to a launcher that never starts fails, so it waits until it has or cannot.
  const awaitLauncher = Effect.suspend(() => {
    const launcher = launch();
    return launcher === undefined ? Effect.void : Deferred.await(launcher.ready);
  }).pipe(Effect.andThen(warnUnavailable));

  const path = yield* Path.Path;
  // The launcher is asked for a command only when all it said about the one before has been read. So
  // a pid goes out as its command starts, and is not lost in the launcher behind other messages.
  // The start itself cannot be cancelled, so whatever may take long comes before it.
  const turn = yield* Semaphore.make(1);
  const awaitTurn = Effect.fn("ProcessLauncher.awaitTurn")(function* (turnScope: Scope.Scope) {
    yield* Scope.provide(turn.takeScoped(1), turnScope);
    yield* awaitLauncher;
  });
  const inTurn = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, ({ spawn }) =>
      ChildProcessSpawner.make((command) =>
        Effect.scopedWith((turnScope) =>
          checkCwds(path, command).pipe(
            Effect.andThen(awaitTurn(turnScope)),
            beforeStart,
            Effect.andThen(spawn(command)),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(NodeChildProcessSpawner.layerWithSpawn(startHosted)),
    // It would check the folder in turn, where a hung mount holds up every command.
    Layer.updateService(FileSystem.FileSystem, (fs) => ({ ...fs, access: () => Effect.void })),
  );

  // The look-up keeps a hung cwd or PATH entry from stalling the launcher, and with it every command.
  // Fresh: the server has already built this layer around the forking spawner.
  const withLookUp = (spawner: typeof NodeChildProcessSpawner.layer) =>
    Effect.map(
      Layer.build(Layer.fresh(NonBlockingSpawner.layer).pipe(Layer.provide(spawner))),
      Context.get(ChildProcessSpawner.ChildProcessSpawner),
    );
  const hosted = yield* withLookUp(inTurn);
  const outliving = yield* withLookUp(NodeChildProcessSpawner.layerWithSpawn(startItself));

  yield* Effect.addFinalizer(
    Effect.fnUntraced(function* () {
      shutDown = true;
      const stopping = [...launchers];
      const ended = Effect.forEach(stopping, (launcher) => Deferred.await(launcher.ended)).pipe(
        Effect.timeoutOption(STOP_TIMEOUT),
      );
      for (const launcher of stopping) {
        // Before any wait, during which the server may be killed.
        settle(launcher, "The server stopped.");
        // Only it can end a command whose pid the server has not read.
        if (launcher.children.size > 0) tell(launcher, { type: "stop" });
        else launcher.worker.kill("SIGKILL");
      }
      if (Option.isSome(yield* ended)) return;
      for (const launcher of stopping) launcher.worker.kill("SIGKILL");
      yield* ended;
    }),
  );
  // Start while the server is still small; the launcher's own fork is the last full-size one.
  launch();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (yield* OutlivesServer) return yield* outliving.spawn(command);
      return refuseUnref(yield* hosted.spawn(command));
    }),
  );
  return Context.make(ChildProcessSpawner.ChildProcessSpawner, spawner).pipe(
    Context.add(ProcessLauncher, { currentPid: Effect.sync(() => current?.worker.pid) }),
  );
});

/** The server's one spawner: memoized, so every build site shares a single launcher. */
export const layerServer = Layer.effectContext(make()).pipe(
  Layer.provide(NonBlockingSpawner.layer),
);
