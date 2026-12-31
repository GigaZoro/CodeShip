// @effect-diagnostics nodeBuiltinImport:off - A test kills the helper mid-handoff and watches its child through a FIFO.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isWindowsCommandNotFound } from "@t3tools/provider-core/server/snapshotProbe";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isFifoHolderHeld, layerHeldProcessGroups } from "@t3tools/shared/processGroup";
import { hostHoldsProcessGroups } from "@t3tools/shared/testing/freedProcessGroups";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { createLineReader } from "@t3tools/shared/testing/lineReader";
import { ProcessLimitsApply } from "@t3tools/shared/processDeadline";

import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as ProcessRunner from "./processRunner.ts";
import { makeStartedProcessSpawner } from "./testUtils/startedProcess.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly shell?: boolean | string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extendEnv?: boolean;
  };
};

function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeHandle(input: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout:
      typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : (input.stdout ?? Stream.empty),
    stderr:
      typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : (input.stderr ?? Stream.empty),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeSpawner(
  f: (
    command: ChildProcessCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
) {
  return ChildProcessSpawner.make((command) => f(asChildProcessCommand(command)));
}

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (input: ProcessRunner.ProcessRunInput) =>
    Effect.service(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((runner) =>
        runner.run({
          ...input,
        }),
      ),
      Effect.provide(
        Layer.effect(ProcessRunner.ProcessRunner, ProcessRunner.make()).pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

describe("runProcess", () => {
  it.effect("passes approved Windows shell text verbatim to the process spawner", () => {
    const shell = String.raw`C:\Windows\System32\cmd.exe`;
    const shellCommand = 'echo create>>"..\\layout marker"';
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(shellCommand);
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe(shell);
        return makeHandle({ stdout: "" });
      }),
    );

    return runWith(spawner)({ command: shell, args: [], shellCommand }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
    );
  });

  it.effect("resolves and escapes Windows command shims before spawning", () => {
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(String.raw`C:\Windows\System32\cmd.exe`);
        expect(command.options.env?.T3CODE_BATCH).toBe(
          [
            '^"C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd^"',
            '^"repos^"',
            '^"pr^"',
            '^"list^"',
            '^"--source-branch^"',
            '^"feature^ ^&^ release^"',
          ].join(" "),
        );
        expect(command.args).toContain("%T3CODE_BATCH%");
        expect(command.options.shell).toBe(false);
        expect(command.options.extendEnv).toBe(true);
        expect(command.options.env?.AZURE_CONFIG_DIR).toBe("C:\\Users\\tester\\.azure");
        return makeHandle({ stdout: "[]" });
      }),
    );

    return runWith(spawner)({
      command: "az",
      args: ["repos", "pr", "list", "--source-branch", "feature & release"],
      env: { AZURE_CONFIG_DIR: "C:\\Users\\tester\\.azure" },
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      }),
      Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
        env.PATH === "C:\\Users\\tester\\AppData\\Roaming\\npm" &&
        env.AZURE_CONFIG_DIR === "C:\\Users\\tester\\.azure"
          ? "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd"
          : undefined,
      ),
      Effect.map((result) => {
        expect(result.stdout).toBe("[]");
      }),
    );
  });

  it.effect("types spawn failures that the platform spawner throws synchronously", () =>
    Effect.gen(function* () {
      // File-valued PATH entries make spawn throw ENOTDIR synchronously, arriving through Effect.callback as a defect.
      const defect = Object.assign(new Error("spawn jj ENOTDIR"), { code: "ENOTDIR" });
      const spawner = makeSpawner(() =>
        Effect.callback<never, never>(() => {
          throw defect;
        }),
      );

      const error = yield* runWith(spawner)({
        command: "jj",
        args: ["--version"],
        cwd: "/repo",
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessSpawnError");
      if (error._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError");
      }
      expect(error).toMatchObject({ command: "jj", argumentCount: 1, cwd: "/repo" });
      expect(error.cause).toBe(defect);
    }),
  );

  it.effect("reports child startup before delivering cancellation during acquisition", () =>
    Effect.gen(function* () {
      let started = false;
      const spawner = makeSpawner(() =>
        Effect.withFiber((fiber) =>
          Effect.sync(() => {
            fiber.interruptUnsafe();
            return makeHandle({});
          }),
        ),
      );
      const result = yield* runWith(spawner)({
        command: "git",
        args: ["restore"],
        onSpawn: () => {
          started = true;
        },
      }).pipe(Effect.exit);
      expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(started).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("fails when output exceeds max buffer in default mode", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessOutputLimitError");
      if (error._tag !== "ProcessOutputLimitError") {
        return expect.fail("Expected ProcessOutputLimitError");
      }
      expect(error).toMatchObject({
        stream: "stdout",
        maxBytes: 128,
        observedBytes: 2048,
      });
      expect(error.message).toBe(
        "Process 'fake' stdout produced 2048 bytes, exceeding the 128 byte limit",
      );
    }),
  );

  it.effect("accepts output at the byte limit followed by an empty chunk", () =>
    Effect.gen(function* () {
      const output = new TextEncoder().encode("exactly");
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.make(output, new Uint8Array()),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["exact-limit"],
        maxOutputBytes: output.byteLength,
      });

      expect(result.stdout).toBe("exactly");
    }),
  );

  it.effect("fails fast on output limit before timeout for long-running output", () =>
    Effect.gen(function* () {
      const textChunk = "x".repeat(64);
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.fromIterable(Array.from({ length: 10 }, () => textChunk)).pipe(
              Stream.encodeText,
            ),
            exitCode: Effect.never,
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["spam-stdout"],
        maxOutputBytes: 128,
        timeout: "2 seconds",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ProcessRunner.ProcessOutputLimitError);
    }),
  );

  it.effect("truncates output when outputMode is truncate", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(128);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(false);
    }),
  );

  it.live("returns the result of a process that exited while the event loop was blocked", () =>
    Effect.gen(function* () {
      const result = yield* runWith(yield* makeStartedProcessSpawner())({
        command: process.execPath,
        args: [],
        timeout: "500 millis",
        // In the check phase, as a busy server's work is, so its timers run before the next poll.
        onSpawn: () => {
          setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000));
        },
      });

      expect(result.code).toBe(0);
    }).pipe(
      Effect.provideService(ProcessLimitsApply, Effect.succeed(true)),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) => {
              const text = decoder.decode(chunk, { stream: true });
              return text.includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void;
            }),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-echo"],
        stdin: "stdin payload",
      });

      expect(result.stdout).toBe("stdin payload");
      expect(result.code).toBe(0);
    }),
  );
});

// The server's spawner stack, as server.ts builds it.
const layerLaunched = ProcessRunner.layer.pipe(Layer.provide(ProcessLauncher.layerServer));

const require = NodeModule.createRequire(import.meta.url);
const childProcess: typeof NodeChildProcess = require("node:child_process");
const { promises } = NodeFS;

/**
 * The spawner of a launcher that starts now, such as after `replaceHelper`. Effect's own checks keep
 * the function that Node had when they were loaded, so they first ask the one that a test replaced.
 */
const buildLauncher = Layer.build(ProcessLauncher.layerServer).pipe(
  Effect.map(Context.get(ChildProcessSpawner.ChildProcessSpawner)),
  Effect.updateService(FileSystem.FileSystem, (fs) => ({
    ...fs,
    access: (path, options) =>
      Effect.andThen(
        Effect.promise(() => promises.access(path).catch(() => {})),
        fs.access(path, options),
      ),
  })),
);

/** Replaces a function of a Node module for all who import it, until the scope closes. */
const replaceBuiltin = <Module extends object, Name extends keyof Module>(
  module: Module,
  name: Name,
  replacement: Module[Name],
) => {
  const original = module[name];
  const use = (next: Module[Name]) =>
    Effect.sync(() => {
      module[name] = next;
      NodeModule.syncBuiltinESMExports();
    });
  return Effect.acquireRelease(use(replacement), () => use(original));
};

/** What it returns has the server signal nobody from then on, as if it was killed right there. */
const makeServerCrash = Effect.gen(function* () {
  const kill = process.kill.bind(process);
  let isServerGone = false;
  yield* replaceBuiltin(process, "kill", (...input) => isServerGone || kill(...input));
  return () => void (isServerGone = true);
});

/** The next check of each launcher on its helper. */
const dueChecks: Array<() => void> = [];

/**
 * Has a launcher check on its helper only when a test makes it. On a busy computer it would otherwise
 * give up on a helper that is only slow, or on a frozen one before the test is ready for that.
 */
const holdChecks = Effect.suspend(() => {
  const { setTimeout } = globalThis;
  const interval = Duration.toMillis(ProcessLauncher.CHECK_INTERVAL);
  return replaceBuiltin(globalThis, "setTimeout", ((run: () => void, ...rest: Array<number>) => {
    if (rest[0] !== interval) return setTimeout(run, ...rest);
    dueChecks.push(run);
    return { unref: () => {} };
  }) as typeof setTimeout);
}).pipe(Effect.andThen(Effect.addFinalizer(() => Effect.sync(() => dueChecks.splice(0)))));

/** Has the launcher check on its helper, without reading what that said since the check before. */
const makeChecks = (count: number) => {
  for (let made = 0; made < count; made++) dueChecks.splice(0).forEach((check) => check());
};

/** Freezes a helper for so long that its launcher gives up on it. */
const hang = (helper: NodeChildProcess.ChildProcess) => {
  helper.kill("SIGSTOP");
  // Until the first of them, the launcher may have heard from it.
  makeChecks(3);
};

const die = (helper: NodeChildProcess.ChildProcess) => void helper.kill("SIGKILL");

/** Has the server give up `helper`. `miss` fails to write it a message of that type. */
type LoseHelper = (input: {
  readonly helper: NodeChildProcess.ChildProcess;
  readonly channel: Effect.Success<typeof makeChannelPause>;
  readonly miss: (type: string) => void;
}) => void;

/** Aborts when a launcher test fails or times out, before any of its teardown. */
class TestStopped extends Context.Service<TestStopped, AbortSignal>()(
  "t3/processRunner.test/TestStopped",
) {}

/**
 * Runs a test that holds something up. A start cannot be interrupted, so the teardown of a stopped
 * test would wait for ever for a helper that it froze or a message that it kept.
 */
const testLauncher = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) => {
    const controller = new AbortController();
    const stop = Effect.sync(() => controller.abort());
    return holdChecks.pipe(
      Effect.andThen(test),
      Effect.onError(() => stop),
      Effect.scoped,
      Effect.provideService(TestStopped, controller.signal),
      Effect.forkChild,
      Effect.flatMap((running) =>
        Effect.onInterrupt(restore(Fiber.join(running)), () =>
          Effect.andThen(stop, Fiber.interrupt(running)),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

/** Lets go of what a test holds up when the scope closes, or as soon as the test is stopped. */
const releaseWithTest = Effect.fnUntraced(function* (release: () => void) {
  (yield* TestStopped).addEventListener("abort", release, { once: true });
  yield* Effect.addFinalizer(() => Effect.sync(release));
});

type Spawn = typeof NodeChildProcess.spawn;
type StartHelper = (...nodeArguments: ReadonlyArray<string>) => NodeChildProcess.ChildProcess;

/** Stands in for Node's own spawn where a launcher starts its helper, until the scope closes. */
const replaceHelper = Effect.fnUntraced(function* (
  replacement: (start: StartHelper) => NodeChildProcess.ChildProcess,
) {
  const { spawn } = childProcess;
  const stopped = yield* TestStopped;
  const kills: Array<() => void> = [];
  yield* releaseWithTest(() => kills.forEach((kill) => kill()));
  yield* replaceBuiltin(childProcess, "spawn", ((...[file, args, options]: Parameters<Spawn>) => {
    // The launcher of a stopped test may replace the helper it lost, which nothing may hold up.
    if (stopped.aborted || !args.some((arg) => arg.includes("process-launcher"))) {
      return spawn(file, args, options);
    }
    return replacement((...nodeArguments) => {
      const helper = spawn(file, [...nodeArguments, ...args], options);
      // Taken now, because a test can replace the helper's own.
      kills.push(helper.kill.bind(helper, "SIGKILL"));
      return helper;
    });
  }) as Spawn);
});

interface HelperMessage {
  readonly type: string;
  readonly pid?: number;
  readonly fd?: number;
}

/** Has `receive` read what a helper writes. The server reads only what that hands to `deliver`. */
const interceptMessages = (
  helper: NodeChildProcess.ChildProcess,
  receive: (
    message: HelperMessage,
    socket: NodeNet.Socket | undefined,
    deliver: (message: HelperMessage, socket?: NodeNet.Socket) => void,
  ) => void,
) => {
  const emit = helper.emit.bind(helper);
  helper.emit = ((event: string, ...rest: Array<unknown>) => {
    if (event !== "message") return emit(event, ...rest);
    const [message, socket] = rest as [HelperMessage, NodeNet.Socket | undefined];
    receive(message, socket, (...delivered) => emit("message", ...delivered));
    return true;
  }) as typeof helper.emit;
};

interface HelperRequest {
  readonly type: string;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
}

/** Has `write` do what the server's writes to a helper do. `send` is Node's own write. */
const interceptRequests = (
  helper: NodeChildProcess.ChildProcess,
  write: (request: HelperRequest, send: () => boolean, callback: (error: Error) => void) => boolean,
) => {
  const send = helper.send.bind(helper);
  helper.send = ((request: HelperRequest, callback: (error: Error) => void) =>
    write(request, () => send(request, callback as never), callback)) as typeof helper.send;
};

/** Named without symlinks, as a command that runs in it names it, wherever TMPDIR leads. */
const makeTempFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
});

const makeFifo = Effect.fnUntraced(function* () {
  const fifo = `${yield* makeTempFolder}/fifo`;
  NodeChildProcess.execFileSync("mkfifo", [fifo]);
  return fifo;
});

/** Reads a FIFO without waiting for a writer. It ends once the last writer is gone. */
const readFifo = (fifo: string) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new NodeNet.Socket({
          fd: NodeFS.openSync(fifo, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK),
          readable: true,
          writable: false,
        }),
    ),
    (reader) =>
      Effect.sync(() => {
        try {
          // A command that opened it from now on would wait for a reader for ever.
          NodeFS.rmSync(fifo);
        } finally {
          reader.destroy();
        }
      }),
  );

const openLease = (fifo: string) => {
  // Without a reader yet, opening it only to write would wait for one.
  const both = NodeFS.openSync(fifo, "r+");
  let held: number | undefined;
  try {
    held = NodeFS.openSync(fifo, "w");
  } finally {
    NodeFS.closeSync(both);
  }
  return {
    fifo,
    end: (lastWords = "") => {
      if (held === undefined) return;
      const fd = held;
      held = undefined;
      try {
        // A command that opened it from now on would wait for a writer for ever.
        NodeFS.rmSync(fifo);
        NodeFS.writeSync(fd, lastWords);
      } finally {
        NodeFS.closeSync(fd);
      }
    },
  };
};

/**
 * A FIFO for a command to read, which ends with the test at the latest. That ends a command too of
 * which neither the server nor a helper knows any more, or for whose end the teardown would wait.
 */
const makeLease = Effect.fnUntraced(function* () {
  const lease = openLease(yield* makeFifo());
  yield* releaseWithTest(() => lease.end());
  return lease;
});

/**
 * A command that runs until it is killed, watched from outside its launcher. A `script` of its own
 * tells fd 3 that it runs, and ends once fd 4 does.
 */
const makeWatchedCommand = Effect.fnUntraced(function* (
  options: ChildProcess.CommandOptions,
  script = "echo running >&3; exec cat <&4",
  ...args: ReadonlyArray<string>
) {
  const lease = yield* makeLease();
  const fifo = yield* makeFifo();
  const reader = yield* readFifo(fifo);
  const { nextLine } = createLineReader(reader);
  const gone = Deferred.makeUnsafe<void>();
  reader.once("end", () => Deferred.doneUnsafe(gone, Exit.void));
  return {
    command: ChildProcess.make(
      "sh",
      // Opens the lease first: once it says that it runs, the test may end the lease.
      ["-c", `exec 3>"$0" 4<"$1"; ${script}`, fifo, lease.fifo, ...args],
      options,
    ),
    /** Ends one of these commands, which first prints `lastWords`. */
    end: (lastWords: string) => Effect.sync(() => lease.end(lastWords)),
    /** Waits until `count` more of these commands run. */
    waitForRunning: (count: number) =>
      Effect.replicateEffect(Effect.promise(nextLine), count, { discard: true }),
    /** Waits until none of these commands runs. A FIFO that nobody opened to write has no end. */
    gone: Effect.andThen(
      Effect.sync(() => NodeFS.closeSync(NodeFS.openSync(fifo, "r+"))),
      Deferred.await(gone),
    ),
  };
});

/**
 * A command that starts a watched one in its own process group. It ends with `code` once `leave` says
 * so, and leaves that one behind.
 */
const makeLeavingCommand = Effect.fnUntraced(function* (code = 0) {
  const { command, ...leftBehind } = yield* makeWatchedCommand({});
  const lease = yield* makeLease();
  return {
    ...leftBehind,
    command: ChildProcess.make(
      "sh",
      [
        "-c",
        `exec 3<"$0"; "$@" & read -r _ <&3; exit ${code}`,
        lease.fifo,
        command.command,
        ...command.args,
      ],
      { detached: true },
    ),
    leave: Effect.sync(() => lease.end("\n")),
  };
});

/** The handle of a helper's channel, which Node keeps to itself. */
const channelOf = (helper: NodeChildProcess.ChildProcess) => {
  const key = Object.getOwnPropertySymbols(helper).find(
    ({ description }) => description === "kChannelHandle",
  )!;
  return (
    helper as unknown as Record<symbol, { readStop(): void; readStart(): void; hasRef(): boolean }>
  )[key]!;
};

/**
 * Can stop this process from reading a helper's channel, as while it is busy. It reads on at the
 * latest when the scope closes, just before a launcher built or a command started earlier in that
 * scope stops, which waits for what the channel still holds.
 */
const makeChannelPause = Effect.gen(function* () {
  let channel: ReturnType<typeof channelOf> | undefined;
  const resume = () => channel?.readStart();
  yield* releaseWithTest(resume);
  return {
    pause: (helper: NodeChildProcess.ChildProcess) => {
      channel = channelOf(helper);
      channel.readStop();
    },
    resume,
  };
});

/**
 * A helper started with `argument` answers `request` with how many commands it runs, once it has
 * handled every request before it. Until then, it may not have written the pid of one that runs.
 */
const makeReport = Effect.fnUntraced(function* () {
  const fifo = yield* makeFifo();
  const { nextLine } = createLineReader(yield* readFifo(fifo));
  return {
    argument: `--import=data:text/javascript,${encodeURIComponent(`
      import { readFileSync, writeFileSync } from "node:fs";
      process.on("message", ({ isReport }) => {
        if (!isReport) return;
        const children = readFileSync("/proc/self/task/" + process.pid + "/children", "utf8");
        // One that ended is listed, as a zombie, until this process hears of its end. A missing command
        // line would not tell: one that has only just started has none yet either.
        const running = (children.match(/\\d+/g) ?? []).filter(
          (pid) => !/\\) [ZX]/.test(readFileSync("/proc/" + pid + "/stat", "utf8")),
        );
        writeFileSync("${fifo}", running.length + "\\n");
      });`)}`,
    request: { isReport: true },
    running: Effect.map(Effect.promise(nextLine), Number),
  };
});

/** A helper started with `argument` tells `heard` of each command whose end it has handled. */
const makeEndWatch = Effect.fnUntraced(function* () {
  const fifo = yield* makeFifo();
  const { nextLine } = createLineReader(yield* readFifo(fifo));
  return {
    argument: `--import=data:text/javascript,${encodeURIComponent(`
      import childProcess from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { spawn } = childProcess;
      childProcess.spawn = (...input) => {
        const child = spawn(...input);
        // The helper listens for it too, but only from later on.
        child.on("exit", () => setImmediate(() => writeFileSync("${fifo}", "ended\\n")));
        return child;
      };
      syncBuiltinESMExports();`)}`,
    heard: Effect.promise(nextLine),
  };
});

/** Starts a helper that cannot write messages of type `failing`, or of the one it is sent later. */
const failingWrites = (failing?: string) =>
  `--import=data:text/javascript,${encodeURIComponent(`
  const send = process.send.bind(process);
  let failing = ${JSON.stringify(failing)};
  process.on("message", (request) => { failing = request.failing ?? failing; });
  process.send = (event, socket, options, callback) => {
    if (event.type !== failing) return send(event, socket, options, callback);
    process.nextTick(callback, new Error("write ENOMEM"));
    return true;
  };`)}`;

/**
 * A folder whose every check, which comes before a start in it, is held up until `finish` or the end
 * of the test: all launchers of this process share the few checks that can run at once.
 */
const makeSlowFolder = Effect.gen(function* () {
  const cwd = yield* makeTempFolder;
  const begun = Deferred.makeUnsafe<void>();
  const finished = Promise.withResolvers<void>();
  yield* releaseWithTest(finished.resolve);
  const { access } = promises;
  yield* replaceBuiltin(promises, "access", async (path, mode) => {
    if (path === cwd) {
      Deferred.doneUnsafe(begun, Exit.void);
      await finished.promise;
    }
    return access(path, mode);
  });
  return { cwd, begun: Deferred.await(begun), finish: Effect.sync(finished.resolve) };
});

/**
 * Holds back the helper's first message of `type`, until what `heldBack` gives is called. Without
 * "spawn" every other command waits for its turn, and without "ready" all wait for the helper.
 */
const makeSlowHelper = Effect.fnUntraced(function* (type?: string) {
  const asked: Array<string> = [];
  const heldBack = Deferred.makeUnsafe<() => void>();
  yield* replaceHelper((start) => {
    const helper = start();
    interceptRequests(helper, (request, send) => {
      if (request.type === "spawn") asked.push([request.command, ...request.args!].join(" "));
      return send();
    });
    interceptMessages(helper, (message, socket, deliver) => {
      if (message.type !== type || Deferred.isDoneUnsafe(heldBack)) deliver(message, socket);
      else
        Deferred.doneUnsafe(
          heldBack,
          Exit.succeed(() => deliver(message, socket)),
        );
    });
    return helper;
  });
  return {
    /** The commands that the server asked its helper for. */
    asked,
    heldBack: Deferred.await(heldBack),
  };
});

type Spawner = ChildProcessSpawner.ChildProcessSpawner["Service"];

/** The spawner of the server, which holds each command's process group over its launcher. */
const holdGroups = (launched: Spawner) =>
  Effect.map(
    Layer.build(
      layerHeldProcessGroups.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, launched)),
      ),
    ),
    Context.get(ChildProcessSpawner.ChildProcessSpawner),
  );

/** A command that only its start finds missing: `env` cannot start it, so nothing looks for it. */
const missing = ChildProcess.make("/t3code=missing");

/** Tells of the callers that `watch` is around, each once it waits for its turn to start a command. */
const makeTurnWatch = Effect.map(Queue.unbounded<void>(), (waits) => {
  const tracer = Tracer.make({
    span: (options) => {
      if (options.name === "ProcessLauncher.awaitTurn") Queue.offerUnsafe(waits, undefined);
      return new Tracer.NativeSpan(options);
    },
  });
  return {
    watch: Effect.withTracer(tracer),
    /** Waits until `count` more of them wait. One whose turn it is has asked for its command. */
    waiting: (count: number) => Queue.takeN(waits, count),
  };
});

interface StartInput {
  readonly launched: Spawner;
  readonly command: string;
  readonly cwd?: string;
  readonly onSpawn: () => void;
}

// All but the first protect the start, so that they do not lose the command that it returns.
const waysToStart: ReadonlyArray<{
  readonly caller: string;
  readonly start: (
    input: StartInput,
  ) => Effect.Effect<void, PlatformError.PlatformError | ProcessRunner.ProcessRunError>;
}> = [
  {
    caller: "of the launcher",
    start: ({ launched, command, cwd }) =>
      Effect.scoped(Effect.asVoid(launched.spawn(ChildProcess.make(command, [], { cwd })))),
  },
  {
    caller: "that holds its process group",
    start: ({ launched, command, cwd }) =>
      Effect.scoped(
        Effect.flatMap(holdGroups(launched), ({ spawn }) =>
          Effect.asVoid(spawn(ChildProcess.make(command, [], { cwd }))),
        ),
      ),
  },
  {
    caller: "that is told of the start",
    start: ({ launched, ...input }) => Effect.asVoid(runWith(launched)({ ...input, args: [] })),
  },
  {
    caller: "that does both",
    start: ({ launched, ...input }) =>
      Effect.scoped(
        Effect.flatMap(holdGroups(launched), (held) =>
          Effect.asVoid(runWith(held)({ ...input, args: [] })),
        ),
      ),
  },
];

/** Ends the helper while the folder of a command, which prints its parent's pid, is checked. */
const loseHelperInCheck = Effect.fnUntraced(function* ({
  lose,
  nextStarts = true,
}: {
  readonly lose: (helper: NodeChildProcess.ChildProcess) => void;
  readonly nextStarts?: boolean;
}) {
  const helpers: Array<NodeChildProcess.ChildProcess> = [];
  const lost = Deferred.makeUnsafe<void>();
  yield* replaceHelper((start) => {
    const helper = start();
    if (helpers.push(helper) > 1 && !nextStarts) process.nextTick(hang, helper);
    helper.once("disconnect", () => Deferred.doneUnsafe(lost, Exit.void));
    return helper;
  });
  const folder = yield* makeSlowFolder;
  const spawner = yield* buildLauncher;
  const parent = yield* Effect.forkScoped(
    spawner.string(ChildProcess.make("sh", ["-c", "echo $PPID"], { cwd: folder.cwd })),
  );
  yield* folder.begun;
  // Another command is not held up by that, and shows that the helper has started.
  yield* spawner.exitCode(ChildProcess.make("true"));
  lose(helpers[0]!);
  yield* Deferred.await(lost);
  yield* folder.finish;
  return { parent, helpers };
});

/** Starts `command` as the rest of a pipeline, just when the helper of the first part has died. */
const startThroughNext = Effect.fnUntraced(function* (
  command: ChildProcess.Command,
  onNext: (helper: NodeChildProcess.ChildProcess) => void = () => {},
) {
  const helpers: Array<NodeChildProcess.ChildProcess> = [];
  yield* replaceHelper((start) => {
    const helper = start();
    if (helpers.push(helper) > 1) {
      onNext(helper);
      return helper;
    }
    interceptMessages(helper, (message, socket, deliver) => {
      if (message.type === "spawn") {
        // The server can learn of its end before it has read the last that it wrote.
        helper.emit("exit", null, "SIGKILL");
        helper.kill("SIGKILL");
      }
      deliver(message, socket);
    });
    return helper;
  });
  const spawner = yield* buildLauncher;
  const handle = yield* spawner.spawn(ChildProcess.make("cat").pipe(ChildProcess.pipeTo(command)));
  return { handle, helpers };
});

interface WatchedCommand extends Effect.Success<ReturnType<typeof makeWatchedCommand>> {
  readonly leave?: Effect.Effect<void>;
}

/** Runs a command of which the server has read nothing, not even its pid, until it is stopped. */
const startUnread = Effect.fnUntraced(function* ({
  command,
  gone,
  leave,
  waitForRunning,
}: WatchedCommand) {
  const report = yield* makeReport();
  const ends = yield* makeEndWatch();
  const server = yield* Scope.fork(yield* Effect.scope);
  let helper!: NodeChildProcess.ChildProcess;
  yield* replaceHelper((start) => {
    helper = start(report.argument, ends.argument);
    interceptRequests(helper, (request, send) => {
      if (request.type !== "spawn") return send();
      channel.pause(helper);
      send();
      return helper.send(report.request);
    });
    return helper;
  });
  const { spawn } = yield* Scope.provide(buildLauncher, server);
  const channel = yield* Scope.provide(makeChannelPause, server);
  yield* Effect.forkScoped(spawn(command), { startImmediately: true });
  expect(yield* report.running, "how many commands the helper runs").toBe(1);
  yield* waitForRunning(1);
  if (leave !== undefined) yield* Effect.andThen(leave, ends.heard);
  return { helper, readOn: channel.resume, stopServer: Scope.close(server, Exit.void), gone };
});

/** Starts a command in the server's process group, which then runs in one that it makes itself. */
const inGroupOfItsMaking = (command: ChildProcess.StandardCommand) =>
  // Without a limit, it only makes that group and waits. Killed alone, it leaves the command behind.
  ChildProcess.make("timeout", ["0", command.command, ...command.args], {
    ...command.options,
    detached: false,
  });

// A child without a group of its own is in the server's, which must not be signalled.
const everyGroup = [
  { where: "in its own process group", make: makeWatchedCommand({ detached: true }) },
  { where: "in the server's process group", make: makeWatchedCommand({ detached: false }) },
  {
    where: "in a process group that it made itself",
    make: Effect.map(makeWatchedCommand({}), (watched) => ({
      ...watched,
      command: inGroupOfItsMaking(watched.command),
    })),
  },
];

/** The same command with other options. */
const withOptions = (command: ChildProcess.StandardCommand, options: ChildProcess.CommandOptions) =>
  ChildProcess.make(command.command, command.args, { ...command.options, ...options });

/** The groups that a command can leave others behind in. `put` has it run in that one. */
const ownGroups = [
  { group: "its process group", put: (command: ChildProcess.StandardCommand) => command },
  { group: "a process group that it made itself", put: inGroupOfItsMaking },
];

const whatIsStarted: ReadonlyArray<{
  readonly what: string;
  readonly make: Effect.Effect<
    WatchedCommand,
    PlatformError.PlatformError,
    FileSystem.FileSystem | Scope.Scope | TestStopped
  >;
}> = [
  ...everyGroup.map(({ where, make }) => ({ what: `a command ${where}`, make })),
  ...ownGroups.map(({ group, put }) => ({
    what: `what a command left behind in ${group}`,
    make: Effect.map(makeLeavingCommand(), (leaving) => ({
      ...leaving,
      command: put(leaving.command),
    })),
  })),
];

/** A command that ends on SIGTERM and leaves a watched one behind, which ignores that signal. */
const makeHalfDeafCommand = Effect.map(makeWatchedCommand({}), ({ command, ...watched }) => ({
  ...watched,
  command: ChildProcess.make(
    "sh",
    ["-c", `(trap "" TERM; exec "$0" "$@") & wait`, command.command, ...command.args],
    { forceKillAfter: "100 millis" },
  ),
}));

/**
 * A deaf member ignores SIGTERM. One in the server's process group has no row: only the command itself
 * can be told apart there.
 */
const deafMembers = [
  { what: "a deaf member of a command's group", make: makeHalfDeafCommand },
  {
    what: "a deaf member of a self-made group",
    make: Effect.map(makeHalfDeafCommand, (halfDeaf) => ({
      ...halfDeaf,
      command: inGroupOfItsMaking(halfDeaf.command),
    })),
  },
  {
    what: "a deaf member of a group that a command makes only on SIGTERM, as it ends",
    make: makeWatchedCommand(
      { detached: false, forceKillAfter: "100 millis" },
      `trap 'exec timeout 0 sh -c "$2"' TERM; echo running >&3; read -r _ <&4`,
      `(trap "" TERM; exec cat <&4) &`,
    ),
  },
];

/** Makes a group, starts a command in it and goes back, so that a signal to the group misses it. */
const outsideItsGroup = `
import os
servers = os.getpgrp()
os.setpgid(0, 0)
if os.fork() == 0:
    os.dup2(4, 0)
    os.execvp("cat", ["cat"])
os.setpgid(0, servers)
os.write(3, b"running\\n")
os.execvp("sh", ["sh", "-c", "read -r _ <&4"])
`;

/** What a caller ends with a command. */
const whatIsEnded = [
  ...everyGroup.map(({ where, make }) => ({ what: `a command ${where}`, make })),
  ...deafMembers,
  {
    what: "a command outside the process group that it made itself",
    make: makeWatchedCommand(
      { detached: false, forceKillAfter: "100 millis" },
      `exec python3 -c "$2"`,
      outsideItsGroup,
    ),
  },
];

// A command's $PPID, which is the server's own pid if no helper started it.
const expectHelperPid = (stdout: string) => {
  expect(stdout.trim()).toMatch(/^[1-9]\d*$/);
  const pid = Number(stdout.trim());
  expect(pid, "the command's parent process is the server process itself").not.toBe(process.pid);
  return pid;
};

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("testLauncher", () => {
  const startCat = Effect.gen(function* () {
    const { spawn } = yield* buildLauncher;
    yield* Effect.forkScoped(spawn(ChildProcess.make("cat")), { startImmediately: true });
  });

  // Each would hold up its own teardown, and with that every test after it.
  it.live.each([
    {
      held: "a helper that cannot be ended",
      hold: Effect.gen(function* () {
        yield* replaceHelper((start) => {
          const helper = start();
          helper.kill("SIGSTOP");
          helper.kill = () => false;
          return helper;
        });
        yield* startCat;
      }),
    },
    {
      held: "a message of the helper",
      hold: Effect.gen(function* () {
        const { heldBack } = yield* makeSlowHelper("spawn");
        yield* startCat;
        yield* heldBack;
      }),
    },
    {
      held: "all checks that can run at once",
      hold: Effect.gen(function* () {
        const { spawn } = yield* buildLauncher;
        for (let check = 0; check < 2; check++) {
          const { cwd, begun } = yield* makeSlowFolder;
          yield* Effect.forkScoped(spawn(ChildProcess.make("true", [], { cwd })));
          yield* begun;
        }
      }),
    },
    {
      held: "the channel of the helper",
      hold: Effect.flatMap(makeWatchedCommand({ detached: true }), startUnread),
    },
  ])("ends a stopped test that holds up $held", ({ hold }) =>
    Effect.gen(function* () {
      const { spawn } = childProcess;
      const ended: Array<Promise<unknown>> = [];
      const watchedSpawn = ((...input: Parameters<Spawn>) => {
        const child = spawn(...input);
        ended.push(NodeEvents.EventEmitter.once(child, "exit"));
        return child;
      }) as Spawn;
      yield* replaceBuiltin(childProcess, "spawn", watchedSpawn);
      const { access } = promises;
      const isHeld = Deferred.makeUnsafe<void>();
      const test = yield* Effect.forkChild(
        testLauncher(
          Effect.andThen(hold, Effect.andThen(Deferred.succeed(isHeld, undefined), Effect.never)),
        ),
      );
      yield* Deferred.await(isHeld);

      yield* Fiber.interrupt(test);

      expect(ended).not.toEqual([]);
      yield* Effect.promise(() => Promise.all(ended));
      expect(childProcess.spawn).toBe(watchedSpawn);
      expect(promises.access).toBe(access);
      const { exitCode } = yield* buildLauncher;
      expect(yield* exitCode(ChildProcess.make("true"))).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("a FIFO of a test", () => {
  it.live.each([
    {
      end: "the writing end when nobody reads its last words",
      error: "EPIPE",
      close: (fifo: string) => Effect.sync(() => openLease(fifo).end("unread")),
    },
    {
      end: "the reading end when the FIFO is gone already",
      error: "ENOENT",
      close: (fifo: string) =>
        Effect.scoped(
          Effect.andThen(
            readFifo(fifo),
            Effect.sync(() => NodeFS.rmSync(fifo)),
          ),
        ),
    },
  ])("closes $end", ({ close, error }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fifo = yield* makeFifo();
      const cause = yield* Effect.flip(Effect.sandbox(close(fifo)));

      expect(Cause.pretty(cause)).toContain(error);
      const open = yield* Effect.forEach(yield* fs.readDirectory("/proc/self/fd"), (fd) =>
        fs.readLink(`/proc/self/fd/${fd}`).pipe(
          // The descriptor that read the folder is in its own list, and closed by now.
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
        ),
      );
      expect(open.join("\n")).not.toContain(NodePath.basename(NodePath.dirname(fifo)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

/**
 * The signals to processes and process groups, and the looks for them, that this process sends. Who adopts
 * the members of a group that has ended may take its time to reap them, so a look finds nobody there
 * once the test says so with `end`, or with `reaped` after SIGKILL.
 */
const watchGroupSignals = Effect.fnUntraced(function* ({ reaped = false } = {}) {
  const kill = process.kill.bind(process);
  const sent: Array<{ readonly target: number; readonly signal: string | number | undefined }> = [];
  const emptied = Deferred.makeUnsafe<void>();
  let ended: number | undefined;
  let reused: number | undefined;
  yield* replaceBuiltin(process, "kill", (pid, signal) => {
    const isGone =
      signal === 0 &&
      (-pid === ended ||
        (reaped && sent.some((earlier) => earlier.target === pid && earlier.signal === "SIGKILL")));
    sent.push({ target: pid, signal });
    if (Math.abs(pid) === reused) return true;
    if (pid >= 0) return kill(pid, signal);
    try {
      if (isGone) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      return kill(pid, signal);
    } catch (error) {
      // Later, so that whoever looked knows it before the test goes on.
      if (signal === 0) setImmediate(() => Deferred.doneUnsafe(emptied, Exit.void));
      throw error;
    }
  });
  return {
    /** What `pid` and its group got. */
    sentTo: (pid: number) => sent.filter(({ target }) => Math.abs(target) === pid),
    /** Has the group `pid` end, whose members have. Waits until a look has found nobody. */
    end: (pid: number) =>
      Effect.andThen(
        Effect.sync(() => void (ended = pid)),
        Deferred.await(emptied),
      ),
    /** From now on `pid` is an unrelated process and its group, to which nothing is really sent. */
    reuse: (pid: number) => {
      sent.length = 0;
      reused = pid;
    },
  };
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux").each([
  { starter: "Effect's own spawner", build: ChildProcessSpawner.ChildProcessSpawner },
  { starter: "the helper", build: buildLauncher },
])("the end of a command that $starter started", ({ build }) => {
  it.live.each(whatIsEnded)("kills $what when its caller kills the command", ({ make }) =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* make;
      const { spawn } = yield* build;
      const { kill } = yield* spawn(command);
      yield* waitForRunning(1);

      yield* kill({ forceKillAfter: "100 millis" });

      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each(whatIsEnded)("kills $what when its caller's scope closes", ({ make }) =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* make;
      const { spawn } = yield* build;
      const caller = yield* Scope.fork(yield* Effect.scope);
      yield* Scope.provide(spawn(command), caller);
      yield* waitForRunning(1);

      yield* Scope.close(caller, Exit.void);

      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each(deafMembers)("kills $what that outlived a kill when that scope closes", ({ make }) =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* make;
      const { spawn } = yield* build;
      const caller = yield* Scope.fork(yield* Effect.scope);
      const { kill } = yield* Scope.provide(spawn(command), caller);
      yield* waitForRunning(1);
      // Without a limit, a kill waits for the group for a second and leaves it.
      yield* kill();

      yield* Scope.close(caller, Exit.void);

      yield* gone;
    }).pipe(testLauncher),
  );

  it.live("kills a deaf member after its limit though the clock of the machine is set back", () =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* makeHalfDeafCommand;
      const { spawn } = yield* build;
      const { kill } = yield* spawn(command);
      yield* waitForRunning(1);
      let hour = 1e6;
      yield* replaceBuiltin(Date, "now", () => (hour -= 1) * 3_600_000);

      yield* kill({ forceKillAfter: "100 millis" });

      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each([
    { missed: "SIGTERM", from: "a kill", options: {} },
    { missed: "SIGKILL", from: "a kill", options: { killSignal: "SIGKILL" } },
    { missed: "SIGKILL", from: "a kill after its limit", options: { forceKillAfter: 0 } },
    { missed: "SIGTERM", from: "the end of a failed command", options: {}, code: 1 },
  ] as const)(
    "leaves a group alone in which $missed of $from finds nobody any more",
    ({ code = 0, missed, options }) =>
      Effect.gen(function* () {
        const { command, leave, waitForRunning } = yield* makeLeavingCommand(code);
        const { spawn } = yield* build;
        const caller = yield* Scope.fork(yield* Effect.scope);
        const { exitCode, kill, pid } = yield* Scope.provide(spawn(command), caller);
        yield* waitForRunning(1);
        const signalProcess = process.kill.bind(process);
        // What was sent there, or asked, since that signal: the number may be another group's.
        let sent: Array<string | number | undefined> | undefined;
        yield* replaceBuiltin(process, "kill", (target, signal) => {
          if (target !== -pid || (sent === undefined && signal === 0)) {
            return signalProcess(target, signal);
          }
          if (sent !== undefined) {
            sent.push(signal);
            return true;
          }
          // An earlier signal is lost, so that they are still there for this one.
          if (signal !== missed) return true;
          sent = [];
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        });
        yield* leave;
        yield* exitCode;

        yield* kill(options);
        yield* Scope.close(caller, Exit.void);

        expect(sent).toEqual([]);
      }).pipe(testLauncher),
  );

  it.live.each([
    ...whatIsStarted.map((started) => ({ ...started, isPiped: false })),
    { what: "a pipeline", make: makeWatchedCommand({}), isPiped: true },
  ])("tells who kills $what with a signal that the system does not have", ({ isPiped, make }) =>
    Effect.gen(function* () {
      const { command, gone, leave, waitForRunning }: WatchedCommand = yield* make;
      const { spawn } = yield* build;
      const { exitCode, kill } = yield* spawn(
        isPiped ? ChildProcess.pipeTo(ChildProcess.make("cat"), command) : command,
      );
      yield* waitForRunning(1);
      if (leave !== undefined) yield* Effect.andThen(leave, exitCode);

      const failure = yield* Effect.flip(kill({ killSignal: "SIGBREAK" }));

      expect(failure.cause).toMatchObject({ code: "ERR_UNKNOWN_SIGNAL" });
      yield* kill({ forceKillAfter: "100 millis" });
      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each(whatIsStarted)(
    "kills $what when its caller's scope closes and the system does not have its signal",
    ({ make }) =>
      Effect.gen(function* () {
        const { command, gone, leave, waitForRunning } = yield* make;
        const { spawn } = yield* build;
        const caller = yield* Scope.fork(yield* Effect.scope);
        const { exitCode } = yield* Scope.provide(
          spawn(withOptions(command, { killSignal: "SIGBREAK" })),
          caller,
        );
        yield* waitForRunning(1);
        if (leave !== undefined) yield* Effect.andThen(leave, exitCode);

        yield* Scope.close(caller, Exit.void);

        yield* gone;
      }).pipe(testLauncher),
  );

  it.live.each([
    ...deafMembers.map((member) => ({ ...member, isPiped: false })),
    {
      what: "a deaf member of each command of a pipeline",
      make: makeHalfDeafCommand,
      isPiped: true,
    },
  ])("kills $what at the limit of a kill that outlasts its caller's scope", ({ isPiped, make }) =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* make;
      const { spawn } = yield* build;
      const caller = yield* Scope.fork(yield* Effect.scope);
      // Without a limit of its own, the close of the scope leaves a deaf member running.
      const patient = withOptions(command, { forceKillAfter: undefined });
      const { kill } = yield* Scope.provide(
        spawn(isPiped ? ChildProcess.pipeTo(patient, patient) : patient),
        caller,
      );
      yield* waitForRunning(isPiped ? 2 : 1);
      let now = 1e9;
      let step = 100;
      yield* replaceBuiltin(performance, "now", () => (now += step));
      const killing = yield* Effect.forkScoped(kill({ forceKillAfter: "1 hour" }), {
        startImmediately: true,
      });
      yield* Scope.close(caller, Exit.void);

      step = Duration.toMillis("1 hour");

      yield* Fiber.join(killing);
      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each(ownGroups)(
    "kills what a command left behind in $group when its caller's scope closes",
    ({ put }) =>
      Effect.gen(function* () {
        const { command, gone, leave, waitForRunning } = yield* makeLeavingCommand();
        const { spawn } = yield* build;
        const caller = yield* Scope.fork(yield* Effect.scope);
        const { exitCode } = yield* Scope.provide(spawn(put(command)), caller);
        yield* waitForRunning(1);
        yield* leave;
        yield* exitCode;

        yield* Scope.close(caller, Exit.void);

        yield* gone;
      }).pipe(testLauncher),
  );

  it.live.each(
    ownGroups.flatMap(({ group, put }) => [
      { group, put, whatever: "", options: {} },
      {
        group,
        put,
        whatever: " though the system does not have its signal",
        options: { killSignal: "SIGBREAK" } as const,
      },
    ]),
  )("kills what a failed command left behind in $group at once$whatever", ({ options, put }) =>
    Effect.gen(function* () {
      const { command, gone, leave, waitForRunning } = yield* makeLeavingCommand(1);
      const { spawn } = yield* build;
      const { exitCode } = yield* spawn(put(withOptions(command, options)));
      yield* waitForRunning(1);
      yield* leave;

      expect(yield* exitCode).toBe(1);

      yield* gone;
    }).pipe(testLauncher),
  );

  it.live.each([{ detached: true }, { detached: false }])(
    "signals nobody once a command has ended that left nobody behind (%o)",
    (options) =>
      Effect.gen(function* () {
        const { command, end, waitForRunning } = yield* makeWatchedCommand(options);
        const { spawn } = yield* build;
        const caller = yield* Scope.fork(yield* Effect.scope);
        const { exitCode, kill, pid } = yield* Scope.provide(spawn(command), caller);
        yield* waitForRunning(1);
        const { reuse, sentTo } = yield* watchGroupSignals();
        yield* end("");
        yield* exitCode;
        reuse(pid);

        yield* kill();
        yield* Scope.close(caller, Exit.void);

        expect(sentTo(pid)).toEqual([]);
      }).pipe(testLauncher),
  );

  it.live.each(ownGroups)(
    "signals nobody once those have ended whom a command left behind in $group",
    ({ put }) =>
      Effect.gen(function* () {
        const { command, end, gone, leave, waitForRunning } = yield* makeLeavingCommand();
        const { spawn } = yield* build;
        const caller = yield* Scope.fork(yield* Effect.scope);
        const { exitCode, kill, pid } = yield* Scope.provide(spawn(put(command)), caller);
        yield* waitForRunning(1);
        const group = yield* watchGroupSignals();
        yield* leave;
        yield* exitCode;
        yield* end("");
        yield* gone;
        yield* group.end(pid);
        group.reuse(pid);

        yield* kill();
        yield* Scope.close(caller, Exit.void);

        expect(group.sentTo(pid)).toEqual([]);
      }).pipe(testLauncher),
  );

  it.live("signals a group that a command made itself no longer once it is gone", () =>
    Effect.gen(function* () {
      const { command, gone, waitForRunning } = yield* makeHalfDeafCommand;
      const { spawn } = yield* build;
      const caller = yield* Scope.fork(yield* Effect.scope);
      const { kill, pid } = yield* Scope.provide(spawn(inGroupOfItsMaking(command)), caller);
      yield* waitForRunning(1);
      const { sentTo } = yield* watchGroupSignals({ reaped: true });
      yield* kill({ forceKillAfter: "100 millis" });
      yield* gone;
      const sent = sentTo(pid);

      yield* Scope.close(caller, Exit.void);

      expect(sentTo(pid)).toEqual(sent);
    }).pipe(testLauncher),
  );
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "a command whose end only the helper has heard of",
  () => {
    it.live.each([{ detached: true }, { detached: false }])(
      "signals nobody who has its number by the time the server hears of it (%o)",
      (options) =>
        Effect.gen(function* () {
          const { command, end, waitForRunning } = yield* makeWatchedCommand(options);
          const { reuse, sentTo } = yield* watchGroupSignals();
          let onExits = () => {};
          yield* replaceHelper((start) => {
            const helper = start();
            interceptMessages(helper, (message, socket, deliver) => {
              if (message.type === "exits") onExits();
              deliver(message, socket);
            });
            return helper;
          });
          const { spawn } = yield* buildLauncher;
          const caller = yield* Scope.fork(yield* Effect.scope);
          const { exitCode, kill, pid } = yield* Scope.provide(spawn(command), caller);
          yield* waitForRunning(1);
          onExits = () => reuse(pid);
          yield* end("");
          yield* exitCode;

          yield* kill();
          yield* Scope.close(caller, Exit.void);

          expect(sentTo(pid)).toEqual([]);
        }).pipe(testLauncher),
    );

    it.live("takes it for ended when its caller kills it", () =>
      Effect.gen(function* () {
        const { command, end, waitForRunning } = yield* makeWatchedCommand({});
        const ends = yield* makeEndWatch();
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => (helper = start(ends.argument)));
        const { spawn } = yield* buildLauncher;
        const channel = yield* makeChannelPause;
        const { kill } = yield* spawn(command);
        yield* waitForRunning(1);
        channel.pause(helper);
        yield* end("");
        yield* ends.heard;

        const killing = yield* Effect.forkScoped(kill(), { startImmediately: true });
        channel.resume();

        yield* Fiber.join(killing);
      }).pipe(testLauncher),
    );
  },
);

describe("ProcessRunner.layer", () => {
  // Forking the server for every git call stalls its event loop in proportion to its RSS.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "launches commands from a helper process instead of forking the server",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({ command: "sh", args: ["-c", "echo $PPID"] });

        expectHelperPid(result.stdout);
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  // A held group adds two pipes, fd3 and fd4, which the helper hands over like the standard ones.
  it.live.skipIf(
    HostProcess.Platform.defaultValue() !== "linux" || !hostHoldsProcessGroups(process.env),
  )("holds a command's group over the helper process", () =>
    Effect.gen(function* () {
      const launcher = yield* ProcessLauncher.ProcessLauncher;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (let run = 0; run < 5; run++) {
        const [stdout, exitCode] = yield* Effect.scoped(
          Effect.flatMap(
            spawner.spawn(ChildProcess.make("sh", ["-c", "echo $PPID; exit 3"])),
            (handle) =>
              Effect.all(
                [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
                { concurrency: "unbounded" },
              ),
          ),
        );
        expect(exitCode).toBe(3);
        expect(expectHelperPid(stdout)).toBe(yield* launcher.currentPid);
      }
    }).pipe(
      Effect.provide(
        layerHeldProcessGroups.pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  // The helper's stdin and stdout are /dev/null, so inherited stdio must come from the server.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "forks the server for a command that inherits its stdio",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make("sh", ["-c", "echo $PPID >&2"], { stdin: "inherit" }),
        );
        const parent = yield* handle.stderr.pipe(Stream.decodeText(), Stream.mkString);

        expect(Number(parent.trim())).toBe(process.pid);
      }).pipe(
        Effect.scoped,
        Effect.provide(ProcessLauncher.layerServer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps its process alive while the helper starts or runs a command",
    () =>
      Effect.gen(function* () {
        let helper!: NodeChildProcess.ChildProcess;
        let ready!: Promise<unknown>;
        yield* replaceHelper((start) => {
          helper = start();
          ready = NodeEvents.EventEmitter.once(helper, "message");
          return helper;
        });
        const { spawn } = yield* buildLauncher;
        const channel = channelOf(helper);
        expect(channel.hasRef()).toBe(true);

        yield* Effect.promise(() => ready);
        expect(channel.hasRef()).toBe(false);

        const command = yield* spawn(ChildProcess.make("cat"));
        expect(channel.hasRef()).toBe(true);

        yield* command.kill();
        // This went on while the server was still handling the message that told of the end.
        yield* Effect.yieldNow;
        expect(channel.hasRef()).toBe(false);
      }).pipe(testLauncher),
  );

  // The helper ends its commands with the server, and a browser is not the server's to close.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves a browser it opened running when the server stops",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const opened = yield* makeFifo();
        const lease = yield* makeLease();
        const bin = yield* makeTempFolder;
        yield* fs.writeFileString(
          `${bin}/xdg-open`,
          `#!/bin/sh\nexec 3<"${lease.fifo}"; echo "$1" >"${opened}"; read -r _ <&3\n`,
          { mode: 0o755 },
        );
        const helperGone = Deferred.makeUnsafe<void>();
        yield* replaceHelper((start) => {
          const helper = start();
          helper.on("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
          return helper;
        });

        yield* Effect.gen(function* () {
          const { nextLine } = createLineReader(yield* readFifo(opened));
          const { launchBrowser } = yield* ExternalLauncher.ExternalLauncher;
          yield* launchBrowser("https://example.com/");
          expect(yield* Effect.promise(nextLine)).toBe("https://example.com/");
        }).pipe(
          Effect.provide(ExternalLauncher.layer.pipe(Layer.provide(ProcessLauncher.layerServer))),
          Effect.updateService(HostProcess.Environment, ({ PATH }) => ({ PATH: `${bin}:${PATH}` })),
        );
        yield* Deferred.await(helperGone);

        expect(isFifoHolderHeld(lease.fifo)).toBe(true);
      }).pipe(testLauncher),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "refuses to leave a command running that its helper would end",
    () =>
      Effect.gen(function* () {
        const { spawn } = yield* buildLauncher;
        const command = yield* spawn(ChildProcess.make("cat"));

        expect((yield* Effect.flip(Effect.asVoid(command.unref))).reason).toMatchObject({
          _tag: "BadArgument",
          description: expect.stringContaining("OutlivesServer"),
        });
      }).pipe(testLauncher),
  );

  // Node then returns a child without pipes and says why only later.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "fails only the command its helper has no descriptors for",
    () =>
      Effect.gen(function* () {
        const launcher = yield* ProcessLauncher.ProcessLauncher;
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const running = yield* spawn(ChildProcess.make("cat"));
        const helper = yield* launcher.currentPid;
        const limitDescriptors = (count: number) =>
          NodeChildProcess.execFileSync("prlimit", [`--pid=${helper}`, `--nofile=${count}:`]);

        limitDescriptors(3);
        const error = yield* Effect.flip(spawn(ChildProcess.make("true")));
        limitDescriptors(1024);
        const next = yield* spawn(ChildProcess.make("sh", ["-c", "echo $PPID"]));
        const nextParent = yield* next.stdout.pipe(Stream.decodeText(), Stream.mkString);
        yield* Stream.run(Stream.encodeText(Stream.make("still there")), running.stdin);

        expect(error.reason).toMatchObject({ cause: { code: "EMFILE" } });
        expect(expectHelperPid(nextParent)).toBe(helper);
        expect(yield* running.stdout.pipe(Stream.decodeText(), Stream.mkString)).toBe(
          "still there",
        );
        expect(yield* running.exitCode).toBe(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(ProcessLauncher.layerServer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  // Node throws some spawn errnos, and returns a child without a channel for others.
  describe.runIf(HostProcess.Platform.defaultValue() === "linux")("without a helper", () => {
    it.live.each([
      {
        problem: "fails to start with ENOMEM",
        replacement: (): NodeChildProcess.ChildProcess => {
          throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
        },
      },
      {
        problem: "fails to start with EMFILE",
        replacement: () => {
          const child = new NodeChildProcess.ChildProcess();
          const error = Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" });
          process.nextTick(() => child.emit("error", error));
          return child;
        },
      },
      {
        problem: "hangs as it starts",
        replacement: (start: StartHelper) => {
          const helper = start();
          process.nextTick(hang, helper);
          return helper;
        },
      },
      {
        problem: "cannot say that it is ready",
        replacement: (start: StartHelper) => start(failingWrites("ready")),
      },
    ])("runs commands natively when it $problem", ({ replacement }) =>
      Effect.gen(function* () {
        yield* replaceHelper(replacement);
        const spawner = yield* buildLauncher;
        const parent = yield* spawner.string(ChildProcess.make("sh", ["-c", "echo $PPID"]));

        expect(Number(parent.trim())).toBe(process.pid);
      }).pipe(testLauncher),
    );
  });

  // Callers report a missing CLI from the NotFound reason.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports a missing command as a NotFound spawn failure",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const error = yield* runner
          .run({ command: "t3code-missing-command", args: [] })
          .pipe(Effect.flip);

        expect(error._tag).toBe("ProcessSpawnError");
        expect(error.cause).toBeInstanceOf(PlatformError.PlatformError);
        expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("NotFound");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills descendants that ignore SIGTERM when a run is interrupted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const stdout = new NodeStream.PassThrough();
        const { nextLine } = createLineReader(stdout);
        const run = yield* runner
          .run({
            command: "sh",
            // The descendant prints its pid only once it ignores SIGTERM.
            args: ["-c", `sh -c 'trap "" TERM; echo $$; exec sleep 1000' & wait`],
            onStdoutChunk: (chunk) => void stdout.write(chunk),
          })
          .pipe(Effect.ensuring(Effect.sync(() => stdout.end())), Effect.forkChild);
        const descendant = Number(yield* Effect.promise(nextLine));
        const ignored = (yield* fs.readFileString(`/proc/${descendant}/status`)).match(
          /^SigIgn:\s*([0-9a-f]+)$/m,
        )?.[1];
        expect(
          BigInt(`0x${ignored ?? "0"}`) & (1n << 14n),
          "the descendant ignores SIGTERM",
        ).not.toBe(0n);
        yield* Fiber.interrupt(run);
        // A killed process stays a zombie until reaped, and a PID namespace's init may never reap it.
        const state = yield* fs.readFileString(`/proc/${descendant}/stat`).pipe(
          Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]),
          // It can also end between the opening of that file and its reading.
          Effect.catchIf(
            ({ reason }) => /^(ENOENT|ESRCH)$/.test((reason.cause as NodeJS.ErrnoException).code!),
            () => Effect.succeed("gone"),
          ),
        );

        expect(["gone", "Z"]).toContain(state);
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "runs in the server's working directory and fails stdin a command never reads",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({ command: "pwd", args: [] });
        const error = yield* runner
          .run({ command: "true", args: [], stdin: "x".repeat(16 * 1024 * 1024) })
          .pipe(Effect.flip);

        expect(result.stdout.trim()).toBe(process.cwd());
        expect(error._tag).toBe("ProcessStdinError");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "rejects a NUL byte in an environment value without echoing the value",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const error = yield* runner
          .run({ command: "true", args: [], env: { T3_TOKEN: "secret\0value" } })
          .pipe(Effect.flip);

        expect(error._tag).toBe("ProcessSpawnError");
        expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("BadArgument");
        expect(String(error.cause)).toContain("T3_TOKEN");
        expect(String(error.cause)).not.toContain("secret");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  // Descendants keep writing after the leader exits; losing the helper must not truncate that.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "delivers output written after the helper process dies",
    () =>
      Effect.gen(function* () {
        const helperGone = Deferred.makeUnsafe<void>();
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => {
          helper = start();
          helper.on("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
          return helper;
        });
        const { spawn } = yield* buildLauncher;
        const lease = yield* makeLease();
        const handle = yield* spawn(
          ChildProcess.make("sh", [
            "-c",
            `exec 3<"$0"; cat <&3 & printf 'before, '; test "$PPID" = "$1"`,
            lease.fifo,
            `${helper.pid}`,
          ]),
        );
        expect(yield* handle.exitCode, "the helper started the command").toBe(0);
        const output = yield* handle.stdout.pipe(
          Stream.tap(() =>
            Effect.gen(function* () {
              helper.kill("SIGKILL");
              yield* Deferred.await(helperGone);
              lease.end("and after\n");
            }),
          ),
          Stream.decodeText(),
          Stream.mkString,
        );

        expect(output).toBe("before, and after\n");
        expect(helper.signalCode).toBe("SIGKILL");
      }).pipe(testLauncher),
  );

  describe.runIf(HostProcess.Platform.defaultValue() === "linux")("when a handoff fails", () => {
    describe.each([
      { end: "dies", lose: die, canBeKilled: true },
      { end: "hangs", lose: hang, canBeKilled: true },
      { end: "hangs in the kernel", lose: hang, canBeKilled: false },
    ])("because the helper $end", ({ lose, canBeKilled }) => {
      it.live.each(everyGroup)("kills a command $where and gets another helper", ({ make }) =>
        Effect.gen(function* () {
          const { command, waitForRunning, gone } = yield* make;
          const helperPaused = Deferred.makeUnsafe<NodeChildProcess.ChildProcess>();
          const helperGone = Deferred.makeUnsafe<void>();
          yield* replaceHelper((start) => {
            const helper = start();
            helper.once("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
            helper.on("message", (event: { readonly type: string }) => {
              if (event.type !== "stdio" || Deferred.isDoneUnsafe(helperPaused)) return;
              helper.kill("SIGSTOP");
              if (!canBeKilled) helper.kill = () => false;
              Deferred.doneUnsafe(helperPaused, Exit.succeed(helper));
            });
            return helper;
          });
          const spawner = yield* buildLauncher;
          const spawning = yield* Effect.forkScoped(spawner.spawn(command));
          const helper = yield* Deferred.await(helperPaused);
          yield* waitForRunning(1);
          lose(helper);

          expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");
          yield* gone;
          const parent = yield* spawner.string(ChildProcess.make("sh", ["-c", "echo $PPID"]));
          expect(expectHelperPid(parent)).not.toBe(helper.pid);
          if (canBeKilled) yield* Deferred.await(helperGone);
        }).pipe(testLauncher),
      );
    });

    // The server may be killed right after, and then nobody else would end them.
    it.live.each<{ readonly helper: string; readonly lose: LoseHelper }>([
      { helper: "hangs", lose: ({ helper }) => hang(helper) },
      { helper: "misses a message", lose: ({ miss }) => miss("ping") },
      {
        helper: "dies with messages unread",
        lose: ({ helper, channel }) => {
          channel.pause(helper);
          process.kill(helper.pid!, "SIGKILL");
        },
      },
    ])("kills what its helper runs as soon as that $helper", ({ lose }) =>
      Effect.gen(function* () {
        const { command, gone, waitForRunning } = yield* makeWatchedCommand({ detached: true });
        const crashServer = yield* makeServerCrash;
        let missed: string | undefined;
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => {
          helper = start();
          interceptRequests(helper, (request, send, callback) => {
            if (request.type !== missed) return send();
            process.nextTick(callback, new Error("write ENOMEM"));
            return true;
          });
          return helper;
        });
        const { spawn } = yield* buildLauncher;
        yield* spawn(command);
        const channel = yield* makeChannelPause;
        yield* waitForRunning(1);
        const kill = helper.kill.bind(helper);
        helper.kill = (signal) => {
          if (signal === "SIGKILL") crashServer();
          return kill(signal);
        };
        // Told after the launcher.
        helper.once("exit", crashServer);

        lose({
          helper,
          channel,
          miss: (type) => {
            missed = type;
            makeChecks(1);
          },
        });

        yield* gone;
      }).pipe(testLauncher),
    );

    it.live("kills a command as soon as it reads its pid when the helper has died", () =>
      Effect.gen(function* () {
        const crashServer = yield* makeServerCrash;
        const { helper, gone, readOn } = yield* startUnread(
          yield* makeWatchedCommand({ detached: true }),
        );
        const helperGone = Deferred.makeUnsafe<void>();
        helper.once("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
        interceptMessages(helper, (message, socket, deliver) => {
          deliver(message, socket);
          if (message.type === "pid") crashServer();
        });

        die(helper);
        yield* Deferred.await(helperGone);
        readOn();

        yield* gone;
      }).pipe(testLauncher),
    );

    // The helper goes on answering pings, so its silence never tells.
    it.live.each([
      { sender: "server", message: "spawn" },
      { sender: "server", message: "exits-read" },
      { sender: "server", message: "ping" },
      { sender: "helper", message: "pid" },
      { sender: "helper", message: "spawn" },
      { sender: "helper", message: "exits" },
      { sender: "helper", message: "error" },
      { sender: "helper", message: "alive" },
    ])(
      "ends the commands of a helper and gets another when the $sender cannot write $message",
      ({ sender, message }) =>
        Effect.gen(function* () {
          const { command, waitForRunning, gone } = yield* makeWatchedCommand({ detached: true });
          const helpers: Array<NodeChildProcess.ChildProcess> = [];
          let canWrite = true;
          yield* replaceHelper((start) => {
            const isBroken = helpers.length === 0;
            const helper = start(...(isBroken ? [failingWrites()] : []));
            helpers.push(helper);
            if (!isBroken) return helper;
            interceptRequests(helper, (request, send, callback) => {
              if (canWrite || request.type !== message) return send();
              process.nextTick(callback, new Error("write ENOMEM"));
              return true;
            });
            return helper;
          });
          const spawner = yield* buildLauncher;
          const running = yield* spawner.spawn(command);
          yield* waitForRunning(1);
          const ending = yield* spawner.spawn(ChildProcess.make("cat"));
          if (sender === "server") canWrite = false;
          else helpers[0]!.send({ failing: message });

          // Between them, these make either side write each of its messages.
          makeChecks(1);
          yield* Effect.all(
            [
              Effect.exit(ending.kill()),
              Effect.exit(spawner.spawn(ChildProcess.make("cat"))),
              Effect.exit(spawner.spawn(missing)),
            ],
            { concurrency: "unbounded" },
          );

          yield* gone;
          yield* Effect.flip(running.exitCode);
          const parent = yield* spawner.string(ChildProcess.make("sh", ["-c", "echo $PPID"]));
          expect(expectHelperPid(parent)).toBe(helpers[1]?.pid);
        }).pipe(testLauncher),
    );

    // Without pipes, nothing but the missing pid tells the server that something is wrong.
    it.live("fails and ends a command without pipes whose pid its helper cannot send", () =>
      Effect.gen(function* () {
        const { command, gone } = yield* makeWatchedCommand({
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        yield* replaceHelper((start) => start(failingWrites("pid")));
        const { spawn } = yield* buildLauncher;

        expect((yield* Effect.flip(spawn(command)))._tag).toBe("PlatformError");
        yield* gone;
      }).pipe(testLauncher),
    );

    it.live("fails only the command whose output pipe its helper cannot send", () =>
      Effect.gen(function* () {
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => (helper = start(failingWrites())));
        const { spawn } = yield* buildLauncher;
        const running = yield* spawn(ChildProcess.make("cat"));
        helper.send({ failing: "stdio" });

        const error = yield* Effect.flip(spawn(ChildProcess.make("cat")));

        expect(error._tag).toBe("PlatformError");
        // Only a helper that goes on can report this end.
        yield* Stream.run(Stream.empty, running.stdin);
        expect(yield* running.exitCode).toBe(0);
      }).pipe(testLauncher),
    );

    // The helper's channel holds some 170 messages. A pid that does not fit would be lost with it.
    describe.each([
      { unread: "the starts of others", ended: 1, refused: 0 },
      { unread: "refusals to start others", ended: 1, refused: 200 },
      { unread: "the ends of others", ended: 200, refused: 0 },
    ])("because the helper dies with $unread unread", ({ ended, refused }) => {
      it.live.each(everyGroup)("kills every command $where", ({ make }) =>
        Effect.gen(function* () {
          const others = yield* makeWatchedCommand({});
          const { command, gone, waitForRunning } = yield* make;
          const report = yield* makeReport();
          const helperGone = Deferred.makeUnsafe<void>();
          let helper!: NodeChildProcess.ChildProcess;
          yield* replaceHelper((start) => {
            helper = start(report.argument);
            helper.on("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
            return helper;
          });
          const { spawn } = yield* buildLauncher;
          const running = yield* Effect.forEach(
            Array<ChildProcess.Command>(ended).fill(others.command),
            (each) => spawn(each),
            { concurrency: "unbounded" },
          );
          yield* others.waitForRunning(ended);

          const channel = yield* makeChannelPause;
          channel.pause(helper);
          for (const { pid } of running) process.kill(pid, "SIGKILL");
          yield* others.gone;
          const callers = yield* Scope.fork(yield* Effect.scope);
          const { watch, waiting } = yield* makeTurnWatch;
          const wanted = [
            ...Array<ChildProcess.Command>(refused).fill(missing),
            ...Array<ChildProcess.Command>(3).fill(command),
          ];
          yield* Effect.forEach(wanted, (each) =>
            Effect.forkIn(watch(Scope.provide(spawn(each), callers)), callers),
          );
          yield* waiting(wanted.length);
          helper.send(report.request);
          yield* waitForRunning(yield* report.running);
          helper.kill("SIGKILL");
          yield* Deferred.await(helperGone);
          channel.resume();

          // Those that the helper was not asked for yet go to the next one, until their callers stop.
          yield* Scope.close(callers, Exit.void);
          yield* gone;
        }).pipe(testLauncher),
      );
    });

    it.live.each([
      { end: "dies", lose: die },
      { end: "hangs", lose: hang },
    ])(
      "starts a command through the next helper when the helper $end before its turn",
      ({ lose }) =>
        Effect.gen(function* () {
          const { parent, helpers } = yield* loseHelperInCheck({ lose });

          expect(expectHelperPid(yield* Fiber.join(parent))).toBe(helpers[1]?.pid);
        }).pipe(testLauncher),
    );

    it.live("starts a command itself when the next helper never starts", () =>
      Effect.gen(function* () {
        const { parent } = yield* loseHelperInCheck({ lose: die, nextStarts: false });

        expect(Number(yield* Fiber.join(parent))).toBe(process.pid);
      }).pipe(testLauncher),
    );

    it.live("starts the rest of a pipeline through the next helper when the helper dies", () =>
      Effect.gen(function* () {
        const { handle, helpers } = yield* startThroughNext(
          ChildProcess.make("sh", ["-c", "echo $PPID"]),
        );
        const parent = yield* Stream.mkString(Stream.decodeText(handle.stdout));

        expect(expectHelperPid(parent)).toBe(helpers[1]?.pid);
      }).pipe(testLauncher),
    );

    // Out of the order in which a helper writes, so nothing else would tell that it never started.
    it.live.each(ownGroups)(
      "fails a command whose end is reported before its start, and ends what it left in $group",
      ({ put }) =>
        Effect.gen(function* () {
          const { command, gone, leave, waitForRunning } = yield* makeLeavingCommand();
          const crashServer = yield* makeServerCrash;
          const { sentTo } = yield* watchGroupSignals();
          let pid = 0;
          yield* replaceHelper((start) => {
            const helper = start();
            interceptMessages(helper, (message, socket, deliver) => {
              if (message.type === "spawn") return;
              if (message.type === "pid") pid = message.pid!;
              deliver(message, socket);
            });
            interceptRequests(helper, (request, send) => {
              // From then on the helper leaves that to the server.
              if (request.type === "exits-read") crashServer();
              return send();
            });
            return helper;
          });
          const { spawn } = yield* buildLauncher;

          const spawning = yield* Effect.forkScoped(spawn(put(command)), {
            startImmediately: true,
          });
          yield* waitForRunning(1);
          yield* leave;

          expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");
          yield* gone;

          expect(pid).toBeGreaterThan(0);
          expect(sentTo(pid)).toEqual([{ target: -pid, signal: "SIGKILL" }]);
        }).pipe(testLauncher),
    );

    it.live.each([{ detached: true }, { detached: false }])(
      "signals nobody when the end of such a command is reported that left nobody behind (%o)",
      (options) =>
        Effect.gen(function* () {
          const { command, end, waitForRunning } = yield* makeWatchedCommand(options);
          const { reuse, sentTo } = yield* watchGroupSignals();
          let pid = 0;
          yield* replaceHelper((start) => {
            const helper = start();
            interceptMessages(helper, (message, socket, deliver) => {
              if (message.type === "spawn") return;
              if (message.type === "pid") pid = message.pid!;
              if (message.type === "exits") reuse(pid);
              deliver(message, socket);
            });
            return helper;
          });
          const { spawn } = yield* buildLauncher;
          const spawning = yield* Effect.forkScoped(spawn(command), { startImmediately: true });
          yield* waitForRunning(1);
          yield* end("");

          expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");

          expect(pid).toBeGreaterThan(0);
          expect(sentTo(pid)).toEqual([]);
        }).pipe(testLauncher),
    );

    // The number of its process group is anybody's once nothing is left in it.
    it.live("leaves alone what a command left behind once the server has read of its end", () =>
      Effect.gen(function* () {
        const { command, end, leave, waitForRunning } = yield* makeLeavingCommand();
        const helperGone = Deferred.makeUnsafe<void>();
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => {
          helper = start();
          helper.on("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
          return helper;
        });
        const { exitCode, spawn } = yield* buildLauncher;
        const handle = yield* spawn(command);
        const output = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(handle.stdout)), {
          startImmediately: true,
        });
        yield* waitForRunning(1);
        yield* leave;
        expect(yield* handle.exitCode).toBe(0);
        // Asked for after the helper was told that the server has read of that.
        yield* exitCode(ChildProcess.make("true"));

        helper.disconnect();
        yield* Deferred.await(helperGone);
        yield* end("still there");

        expect(yield* Fiber.join(output)).toBe("still there");
      }).pipe(testLauncher),
    );

    describe.each(waysToStart)("because a caller $caller gives up", ({ start }) => {
      // `env` cannot start the second, so its folder is checked just before its turn.
      it.live.each(["true", "a=b"])("does not start %s, whose folder is still checked", (command) =>
        Effect.gen(function* () {
          const folder = yield* makeSlowFolder;
          const { asked } = yield* makeSlowHelper();
          const launched = yield* buildLauncher;
          let hasSpawned = false;
          const onSpawn = () => {
            hasSpawned = true;
          };
          const caller = yield* Effect.forkScoped(
            start({ launched, command, cwd: folder.cwd, onSpawn }),
            { startImmediately: true },
          );
          yield* folder.begun;

          yield* Fiber.interrupt(caller);
          yield* folder.finish;
          yield* launched.exitCode(ChildProcess.make("echo"));

          expect({ asked, hasSpawned }).toEqual({
            asked: [expect.stringContaining("echo")],
            hasSpawned: false,
          });
        }).pipe(testLauncher),
      );

      it.live.each([
        { waitsFor: "its turn", type: "spawn", running: ["cat"] },
        { waitsFor: "the helper to start", type: "ready", running: [] },
      ])("starts no command that waits for $waitsFor", ({ type, running }) =>
        Effect.gen(function* () {
          const { asked, heldBack } = yield* makeSlowHelper(type);
          const launched = yield* buildLauncher;
          yield* Effect.forEach(running, (command) =>
            Effect.forkScoped(launched.spawn(ChildProcess.make(command)), {
              startImmediately: true,
            }),
          );
          const endWait = yield* heldBack;
          let hasSpawned = false;
          const onSpawn = () => {
            hasSpawned = true;
          };
          const { watch, waiting } = yield* makeTurnWatch;
          const caller = yield* Effect.forkScoped(
            watch(start({ launched, command: "true", onSpawn })),
          );
          yield* waiting(1);

          yield* Fiber.interrupt(caller);
          endWait();
          yield* launched.exitCode(ChildProcess.make("echo"));

          expect({ asked, hasSpawned }).toEqual({
            asked: [...running, "echo"].map((command) => expect.stringContaining(command)),
            hasSpawned: false,
          });
        }).pipe(testLauncher),
      );
    });

    it.live("tells a caller of its start that was under way when it gave up", () =>
      Effect.gen(function* () {
        const { heldBack } = yield* makeSlowHelper("spawn");
        const launched = yield* buildLauncher;
        let hasSpawned = false;
        const onSpawn = () => {
          hasSpawned = true;
        };
        const caller = yield* Effect.forkScoped(
          runWith(launched)({ command: "cat", args: [], onSpawn }),
          { startImmediately: true },
        );
        const endWait = yield* heldBack;

        const givingUp = yield* Effect.forkScoped(Fiber.interrupt(caller), {
          startImmediately: true,
        });
        endWait();
        yield* Fiber.join(givingUp);

        expect(hasSpawned).toBe(true);
      }).pipe(testLauncher),
    );

    describe("because the server stops", () => {
      it.live.each([
        { where: "through its helper", options: {} },
        { where: "itself", options: { stderr: "inherit" as const } },
        { where: "that would be left running", options: {}, outlives: true },
      ])(
        "starts no command $where whose folder is still checked",
        ({ options, outlives = false }) =>
          Effect.gen(function* () {
            const server = yield* Scope.fork(yield* Effect.scope);
            const { cwd, begun, finish } = yield* makeSlowFolder;
            const { spawn } = yield* Scope.provide(buildLauncher, server);
            const spawning = yield* Effect.forkScoped(
              spawn(ChildProcess.make("true", [], { ...options, cwd })).pipe(
                Effect.provideService(ProcessLauncher.OutlivesServer, outlives),
              ),
            );
            yield* begun;
            yield* Scope.close(server, Exit.void);
            yield* finish;

            expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");
          }).pipe(testLauncher),
      );

      it.live("starts no command that waited for the helper to start", () =>
        Effect.gen(function* () {
          const server = yield* Scope.fork(yield* Effect.scope);
          yield* replaceHelper((start) => {
            const helper = start();
            helper.kill("SIGSTOP");
            return helper;
          });
          const { spawn } = yield* Scope.provide(buildLauncher, server);
          const { watch, waiting } = yield* makeTurnWatch;
          const spawning = yield* Effect.forkScoped(watch(spawn(ChildProcess.make("true"))));
          yield* waiting(1);
          yield* Scope.close(server, Exit.void);

          expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");
        }).pipe(testLauncher),
      );

      // The caller is stopped after that, and the launcher last.
      it.live.each(whatIsEnded)("ends $what that gets its turn before that", ({ make }) =>
        Effect.gen(function* () {
          const { command, gone, waitForRunning } = yield* make;
          const { heldBack } = yield* makeSlowHelper("spawn");
          const server = yield* Scope.fork(yield* Effect.scope);
          const { spawn } = yield* Scope.provide(buildLauncher, server);
          yield* Effect.forkScoped(spawn(ChildProcess.make("cat")), { startImmediately: true });
          const endWait = yield* heldBack;
          const caller = yield* Scope.fork(server);
          yield* Effect.forkIn(Scope.provide(spawn(command), caller), caller);
          const isStopping = Deferred.makeUnsafe<void>();
          const hasRun = Deferred.makeUnsafe<void>();
          yield* releaseWithTest(() => Deferred.doneUnsafe(hasRun, Exit.void));
          yield* Scope.addFinalizer(
            server,
            Effect.andThen(Deferred.succeed(isStopping, undefined), Deferred.await(hasRun)),
          );

          const stopping = yield* Effect.forkScoped(Scope.close(server, Exit.void));
          yield* Deferred.await(isStopping);
          endWait();
          yield* waitForRunning(1);
          yield* Deferred.succeed(hasRun, undefined);
          yield* Fiber.join(stopping);

          yield* gone;
        }).pipe(testLauncher),
      );

      it.live.each(whatIsEnded)("ends $what that is still being handed over", ({ make }) =>
        Effect.gen(function* () {
          const { command, gone, waitForRunning } = yield* make;
          const { heldBack } = yield* makeSlowHelper("spawn");
          const server = yield* Scope.fork(yield* Effect.scope);
          const { spawn } = yield* Scope.provide(buildLauncher, server);
          const caller = yield* Scope.fork(server);
          yield* Effect.forkIn(Scope.provide(spawn(command), caller), caller);
          const handOver = yield* heldBack;
          yield* waitForRunning(1);

          const stopping = yield* Effect.forkScoped(Scope.close(server, Exit.void), {
            startImmediately: true,
          });
          handOver();
          yield* Fiber.join(stopping);

          yield* gone;
        }).pipe(testLauncher),
      );

      // Such as the `git reset` without which a cancelled restore leaves a checkout half changed.
      it.live("runs the clean-up command of a caller that gave up before that", () =>
        Effect.gen(function* () {
          const { heldBack } = yield* makeSlowHelper("spawn");
          const server = yield* Scope.fork(yield* Effect.scope);
          const launched = yield* Scope.provide(buildLauncher, server);
          const { exitCode } = yield* holdGroups(launched);
          yield* Effect.forkScoped(launched.spawn(ChildProcess.make("cat")), {
            startImmediately: true,
          });
          const endWait = yield* heldBack;
          const cleanUp = Effect.exit(exitCode(ChildProcess.make("sh", ["-c", "exit 3"])));
          const cleanedUp = Deferred.makeUnsafe<Effect.Success<typeof cleanUp>>();
          const { watch, waiting } = yield* makeTurnWatch;
          const caller = yield* Effect.forkIn(
            Effect.onInterrupt(Effect.never, () =>
              Effect.flatMap(watch(cleanUp), (exit) => Deferred.succeed(cleanedUp, exit)),
            ),
            server,
            { startImmediately: true },
          );
          yield* Effect.forkScoped(Fiber.interrupt(caller), { startImmediately: true });
          yield* waiting(1);
          const isStopping = Deferred.makeUnsafe<void>();
          yield* Scope.addFinalizer(server, Deferred.succeed(isStopping, undefined));

          const stopping = yield* Effect.forkScoped(Scope.close(server, Exit.void));
          yield* Deferred.await(isStopping);
          endWait();
          yield* Fiber.join(stopping);

          expect(yield* Deferred.await(cleanedUp)).toEqual(Exit.succeed(3));
        }).pipe(testLauncher),
      );
    });

    // `env` would read these names as variables, so they are not entered through it.
    describe("because of the folder of a command that `env` cannot start", () => {
      it.live("holds up no other command while the folder is checked", () =>
        Effect.gen(function* () {
          const folder = yield* makeSlowFolder;
          const { exitCode, spawn } = yield* buildLauncher;
          yield* Effect.forkScoped(spawn(ChildProcess.make("a=b", [], { cwd: folder.cwd })));
          yield* folder.begun;

          expect(yield* exitCode(ChildProcess.make("true"))).toBe(0);
        }).pipe(testLauncher),
      );

      it.live("starts the command without a second check, which would hold up the others", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempFolder;
          yield* fs.writeFileString(`${cwd}/a=b`, "#!/bin/sh\npwd\n", { mode: 0o755 });
          const { string } = yield* buildLauncher.pipe(
            Effect.updateService(FileSystem.FileSystem, (service) => ({
              ...service,
              access: () => Effect.die("checked a second time"),
            })),
          );

          expect(yield* string(ChildProcess.make("./a=b", [], { cwd }))).toBe(`${cwd}\n`);
        }).pipe(testLauncher),
      );

      it.live.each([
        { what: "the command", pipe: (command: ChildProcess.Command) => command },
        {
          what: "a pipeline that ends with it",
          pipe: (command: ChildProcess.Command) =>
            ChildProcess.pipeTo(ChildProcess.make("true"), command),
        },
      ])("fails $what as Node does when the folder is missing", ({ pipe }) =>
        Effect.gen(function* () {
          const native = yield* ChildProcessSpawner.ChildProcessSpawner;
          const launched = yield* buildLauncher;
          const command = pipe(ChildProcess.make("a=b", [], { cwd: "/t3code-missing-folder" }));
          const failure = ({ spawn }: Spawner) =>
            Effect.map(Effect.flip(spawn(command)), ({ message, reason }) => ({ message, reason }));

          expect(yield* failure(launched)).toEqual(yield* failure(native));
        }).pipe(testLauncher),
      );
    });

    it.live("ends a command that a helper runs which it does not know has started", () =>
      Effect.gen(function* () {
        const { command, gone, waitForRunning } = yield* makeWatchedCommand({});
        const server = yield* Scope.fork(yield* Effect.scope);
        const start = startThroughNext(command, (next) => interceptMessages(next, () => {}));
        yield* Effect.forkScoped(Scope.provide(start, server), { startImmediately: true });
        yield* waitForRunning(1);

        yield* Scope.close(server, Exit.void);

        yield* gone;
      }).pipe(testLauncher),
    );

    // The clean-up of a command waits for its end, and runs before the launcher's own.
    it.live.each([
      { where: "in the launcher's scope", isNested: false },
      { where: "in a scope of their own", isNested: true },
    ])("ends the commands $where when the helper hangs and the server stops", ({ isNested }) =>
      Effect.gen(function* () {
        const leaders = yield* makeWatchedCommand({ detached: true });
        const member = yield* makeWatchedCommand({ detached: false });
        const server = yield* Scope.fork(yield* Effect.scope);
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => (helper = start()));
        const { spawn } = yield* Scope.provide(buildLauncher, server);
        const commands = isNested ? yield* Scope.fork(server) : server;
        for (const { command } of [leaders, member, leaders]) {
          yield* Scope.provide(spawn(command), commands);
        }
        yield* leaders.waitForRunning(2);
        yield* member.waitForRunning(1);
        const stopping = yield* Effect.forkScoped(Scope.close(server, Exit.void), {
          startImmediately: true,
        });
        hang(helper);
        yield* Fiber.join(stopping);

        yield* leaders.gone;
        yield* member.gone;
      }).pipe(testLauncher),
    );

    it.live.each(everyGroup)(
      "kills a running command $where when the server stops before it reads that its helper is gone",
      ({ make }) =>
        Effect.gen(function* () {
          const { command, gone, waitForRunning } = yield* make;
          const server = yield* Scope.fork(yield* Effect.scope);
          const helperGone = Deferred.makeUnsafe<void>();
          let helper!: NodeChildProcess.ChildProcess;
          yield* replaceHelper((start) => (helper = start()));

          const { spawn } = yield* Scope.provide(buildLauncher, server);
          yield* spawn(command);
          yield* waitForRunning(1);
          const channel = yield* makeChannelPause;
          channel.pause(helper);
          // Listens after the launcher does, which must know of the exit by then.
          helper.on("exit", () => Deferred.doneUnsafe(helperGone, Exit.void));
          helper.kill("SIGKILL");
          yield* Deferred.await(helperGone);
          const stopping = yield* Effect.forkScoped(Scope.close(server, Exit.void));

          yield* gone;
          channel.resume();
          yield* Fiber.join(stopping);
        }).pipe(testLauncher),
    );

    describe.each([
      {
        cut: "the server stops",
        // It never learns the pid, so only its helper can end the command.
        act: (helper: NodeChildProcess.ChildProcess) => void helper.removeAllListeners("message"),
      },
      {
        cut: "its helper dies and the server stops",
        act: die,
      },
      {
        cut: "its helper hangs and the server stops",
        act: (helper: NodeChildProcess.ChildProcess) => void helper.kill("SIGSTOP"),
      },
      {
        cut: "the server is gone",
        act: async (helper: NodeChildProcess.ChildProcess) => {
          helper.disconnect();
          // Stopped before it knows that, a launcher would kill the helper, which no real one does.
          await NodeEvents.EventEmitter.once(helper, "disconnect");
        },
      },
    ])("when $cut before it knows of the command", ({ act }) => {
      it.live.each(whatIsStarted)("kills $what", ({ make }) =>
        Effect.gen(function* () {
          const { helper, stopServer, gone } = yield* startUnread(yield* make);
          yield* Effect.promise(async () => act(helper));
          yield* stopServer;

          // The server's process may end from here on, so it has read all its helper wrote.
          expect(helper.connected).toBe(false);
          yield* gone;
        }).pipe(testLauncher),
      );
    });

    // On the test clock, the stopping server waits for its hung helper until the test ends that.
    it.effect.each(whatIsStarted)(
      "kills $what as soon as a stopping server learns its pid",
      ({ make }) =>
        Effect.gen(function* () {
          const { helper, stopServer, gone } = yield* startUnread(yield* make);
          helper.kill("SIGSTOP");
          const stopping = yield* Effect.forkScoped(stopServer);

          yield* gone;
          helper.kill("SIGKILL");
          yield* Fiber.join(stopping);
        }).pipe(testLauncher),
    );

    it.live.each(everyGroup)(
      "ends and fails a command $where whose output pipe never arrives",
      ({ make }) =>
        Effect.gen(function* () {
          const { command, waitForRunning, gone } = yield* make;
          const allHandedOver = Deferred.makeUnsafe<() => void>();
          yield* replaceHelper((start) => {
            const helper = start();
            interceptMessages(helper, (message, socket, deliver) => {
              if (message.type === "spawn") {
                Deferred.doneUnsafe(
                  allHandedOver,
                  Exit.succeed(() => deliver(message)),
                );
              } else if (message.type === "stdio" && message.fd === 1) {
                socket?.destroy();
                deliver(message);
              } else deliver(message, socket);
            });
            return helper;
          });
          const { spawn } = yield* buildLauncher;

          const spawning = yield* Effect.forkScoped(spawn(command));
          const deliver = yield* Deferred.await(allHandedOver);
          // A command that is ended before it opens its FIFO is never seen to go.
          yield* waitForRunning(1);
          deliver();

          expect((yield* Effect.flip(Fiber.join(spawning)))._tag).toBe("PlatformError");
          yield* gone;
        }).pipe(testLauncher),
    );
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "replaces a helper that stops answering",
    () =>
      Effect.gen(function* () {
        yield* replaceHelper((start) => {
          const helper = start();
          let spawns = 0;
          interceptRequests(helper, (request, send) => {
            if (request.type === "spawn" && ++spawns === 2) process.nextTick(hang, helper);
            return send();
          });
          return helper;
        });
        yield* Effect.gen(function* () {
          const runner = yield* ProcessRunner.ProcessRunner;
          const launcher = yield* ProcessLauncher.ProcessLauncher;
          const parentPid = runner
            .run({ command: "sh", args: ["-c", "echo $PPID"] })
            .pipe(Effect.map((result) => expectHelperPid(result.stdout)));
          const helper = yield* parentPid;
          expect(yield* launcher.currentPid).toBe(helper);
          const error = yield* runner.run({ command: "true", args: [] }).pipe(Effect.flip);
          const replacement = yield* parentPid;

          expect(error._tag).toBe("ProcessSpawnError");
          expect(replacement).not.toBe(helper);
          expect(replacement).not.toBe(process.pid);
          expect(yield* launcher.currentPid).toBe(replacement);
        }).pipe(
          Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(ProcessLauncher.layerServer))),
        );
      }).pipe(testLauncher),
  );

  // Under load the server reads the helper's replies late; that is not a hung helper.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a helper whose replies wait behind a busy server",
    () =>
      Effect.gen(function* () {
        const spawner = yield* buildLauncher;
        const parentPid = Effect.map(
          spawner.string(ChildProcess.make("sh", ["-c", "echo $PPID"])),
          expectHelperPid,
        );
        const first = yield* parentPid;
        // The server reads nothing between two checks, but something before the next two.
        makeChecks(2);
        const second = yield* parentPid;
        makeChecks(2);
        const third = yield* parentPid;

        expect([second, third]).toEqual([first, first]);
      }).pipe(testLauncher),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports every command that ended while the server was busy",
    () =>
      Effect.gen(function* () {
        let helper!: NodeChildProcess.ChildProcess;
        yield* replaceHelper((start) => (helper = start()));
        const { command, gone } = yield* makeWatchedCommand({ detached: true });
        const { spawn } = yield* buildLauncher;
        // The first end has a message to itself, and the next takes a hundred.
        const commands = yield* Effect.forEach(
          Array<ChildProcess.Command>(102).fill(command),
          (each) => spawn(each),
          { concurrency: "unbounded" },
        );
        const channel = yield* makeChannelPause;
        channel.pause(helper);
        for (const { pid } of commands) process.kill(pid, "SIGKILL");
        yield* gone;
        channel.resume();

        for (const { exitCode } of commands) {
          expect((yield* Effect.flip(exitCode)).reason).toMatchObject({
            cause: { message: expect.stringContaining("SIGKILL") },
          });
        }
      }).pipe(testLauncher),
  );

  describe("in sibling POSIX branches", () => {
    class FirstRunner extends Context.Service<
      FirstRunner,
      ProcessRunner.ProcessRunner["Service"]
    >()("t3/processRunner.test/FirstRunner") {}
    class SecondRunner extends Context.Service<
      SecondRunner,
      ProcessRunner.ProcessRunner["Service"]
    >()("t3/processRunner.test/SecondRunner") {}

    const runnerOver = (label: string) =>
      ProcessRunner.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            makeSpawner(() => Effect.succeed(makeHandle({ stdout: label }))),
          ),
        ),
      );
    const firstBranch = Layer.effect(FirstRunner, ProcessRunner.ProcessRunner).pipe(
      Layer.provide(runnerOver("first")),
    );
    const secondBranch = Layer.effect(SecondRunner, ProcessRunner.ProcessRunner).pipe(
      Layer.provide(runnerOver("second")),
    );

    it.effect.each([
      { builtFirst: "first", branches: Layer.mergeAll(firstBranch, secondBranch) },
      { builtFirst: "second", branches: Layer.mergeAll(secondBranch, firstBranch) },
    ])("runs on each branch's own spawner when the $builtFirst is built first", ({ branches }) =>
      Effect.gen(function* () {
        const first = yield* (yield* FirstRunner).run({ command: "echo", args: [] });
        const second = yield* (yield* SecondRunner).run({ command: "echo", args: [] });
        expect([first.stdout, second.stdout]).toEqual(["first", "second"]);
      }).pipe(
        Effect.provide(branches),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provide(NodeServices.layer),
      ),
    );
  });
});

describe("isWindowsCommandNotFound", () => {
  it.effect("matches the localized German cmd.exe error text", () =>
    Effect.gen(function* () {
      const isCommandNotFound = yield* isWindowsCommandNotFound(
        1,
        "wird nicht als interner oder externer Befehl, betriebsfahiges Programm oder Batch-Datei erkannt",
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(isCommandNotFound).toBe(true);
    }),
  );
});
