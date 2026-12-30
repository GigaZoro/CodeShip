// @effect-diagnostics nodeBuiltinImport:off - blocks real worker threads inside real process starts.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import * as NodeWorkerThreads from "node:worker_threads";

import { query as claudeQuery } from "@anthropic-ai/claude-agent-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { timeoutProcessOption } from "@t3tools/shared/processDeadline";
import { windowsStartTurns } from "@t3tools/shared/processStartTurns";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { processPipe } from "@t3tools/shared/testing/leftoverChild";
import {
  afterMessages,
  pausedStartLimit,
  startElsewhere,
} from "@t3tools/shared/testing/processStarts";
import { WindowsJobHost } from "@t3tools/shared/windowsJob";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { probeClaudeCapabilities } from "../provider/ClaudeProvider.ts";
import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import * as SpawnWorker from "./SpawnWorker.ts";
import * as WorkerProcessSpawner from "./WorkerProcessSpawner.ts";

NodeV8.setFlagsFromString("--expose-gc");
const collectGarbage = NodeVM.runInNewContext("gc") as () => void;

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const threads = vi.hoisted(() => ({
  started: [] as Array<NodeWorkerThreads.Worker>,
  refused: false,
  /**
   * 1 lets the starts that hang go on; the thread that hung last; how many starts hung so far; how
   * many stop helpers were started; 1 has the workers take the host for Windows; 1 has the next
   * start of a stop helper hang.
   */
  stall: new Int32Array(new SharedArrayBuffer(24)),
}));

// A worker blocks inside each start whose command has the argument "hangs", as CreateProcessW can.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const preamble = `{
    const { threadId, workerData: stall } = require("node:worker_threads");
    const childProcess = require("node:child_process");
    const { execFile, spawn } = childProcess;
    const { platform } = process;
    Object.defineProperty(process, "platform", {
      get: () => (Atomics.load(stall, 4) === 1 ? "win32" : platform),
    });
    const enterStart = (args) => {
      const stops = args.includes("stop");
      if (stops) Atomics.add(stall, 3, 1);
      if (args.includes("hangs") || (stops && Atomics.exchange(stall, 5, 0) === 1)) {
        Atomics.store(stall, 1, threadId);
        Atomics.add(stall, 2, 1);
        Atomics.notify(stall, 2);
        Atomics.wait(stall, 0, 0);
      }
    };
    childProcess.execFile = (command, args, ...rest) => {
      enterStart(args);
      return execFile(command, args, ...rest);
    };
    childProcess.spawn = (command, args, options) => {
      enterStart(args);
      return spawn(command, args, options);
    };
  }`;
  class Worker extends actual.Worker {
    constructor(source: string | URL, options?: NodeWorkerThreads.WorkerOptions) {
      if (threads.refused) throw new Error("No thread for a worker");
      super(preamble + String(source), { ...options, workerData: threads.stall });
      threads.started.push(this);
    }
  }
  return { ...actual, Worker };
});

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const readsStdin = { ...quiet, stdin: "pipe" } as const;
const node = (script: string, options?: ChildProcess.CommandOptions) =>
  ChildProcess.make(process.execPath, ["-e", script], options);
const untilStdin = "process.stdin.once('data', () => process.exit(0))";
const endless = "setInterval(() => {}, 1e9)";
/** Tells the pipe it is given that it runs, and holds it. */
const holdsPipe = `const s = require("node:net").connect(process.argv[1], () => s.write(String(process.pid)));
  s.once("close", () => process.exit());`;
const hangs = ChildProcess.make(process.execPath, ["-e", endless, "hangs"], quiet);

const agentsOn = (platform: NodeJS.Platform) =>
  SpawnWorker.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
  );
const commands = WorkerProcessSpawner.layer.pipe(Layer.provide(NodeServices.layer));
const commandsOn = (platform: NodeJS.Platform) =>
  Layer.provide(commands, Layer.succeed(HostProcess.Platform, platform));
const starters = [
  { starter: "a command", spawner: commands },
  { starter: "an agent", spawner: agentsOn("win32") },
];

/**
 * For starts that hang one after another. `begun` waits for the next and answers with its thread.
 * They end with the scope, before what it held until then: to end that can take the same thread.
 */
const hang = Effect.sync(() => {
  Atomics.store(threads.stall, 0, 0);
  let seen = Atomics.load(threads.stall, 2);
  const end = Effect.sync(() => {
    Atomics.store(threads.stall, 0, 1);
    Atomics.notify(threads.stall, 0);
  });
  const begun = Effect.promise(async () => {
    await Atomics.waitAsync(threads.stall, 2, seen++).value;
    const threadId = Atomics.load(threads.stall, 1);
    return threads.started.find((worker) => worker.threadId === threadId)!;
  });
  return {
    begun: Effect.andThen(
      Effect.addFinalizer(() => end),
      begun,
    ),
    end,
  };
});

/** The agent spawner ends a child through its launcher on Windows, and by its number elsewhere. */
const killsAsOnWindows = Effect.acquireRelease(
  Effect.sync(() => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    Atomics.store(threads.stall, 4, 1);
    return platform;
  }),
  (platform) =>
    Effect.sync(() => {
      Atomics.store(threads.stall, 4, 0);
      Object.defineProperty(process, "platform", platform);
    }),
);

/** Answers how many stop helpers were started since. */
const countStopHelpers = Effect.sync(() => {
  const before = Atomics.load(threads.stall, 3);
  return () => Atomics.load(threads.stall, 3) - before;
});

interface JobHostOptions {
  /** It outlives its command. */
  readonly lingers?: boolean;
  /** Its first stop fails. */
  readonly refusesStop?: boolean;
}

/** Starts, reports and ends one command as the Windows job host does. */
const jobHost = ({ lingers = false, refusesStop = false }: JobHostOptions) => `#!${process.execPath}
const fs = require("node:fs");
const [mode, , third, command, ...args] = process.argv.slice(2);
const stopped = __dirname + "/stopped";
if (mode === "stop") {
  const refused = __dirname + "/refused";
  if (${refusesStop} && !fs.existsSync(refused)) {
    fs.mkdirSync(refused);
    process.exit(1);
  }
  // The number of an ended command can be another process's by the second stop.
  if (fs.existsSync(stopped)) process.exit();
  fs.mkdirSync(stopped);
  process.kill(Number(third), "SIGKILL");
} else {
  const control = Number(third);
  const child = require("node:child_process").spawn(command, args, { stdio: "inherit" });
  child.once("exit", (code) => ${lingers} || process.exit(code ?? 1));
  const owner = new (require("node:net").Socket)({ fd: control }).resume();
  owner.once("end", () => child.kill("SIGKILL"));
  // Its job closes with it.
  process.once("SIGTERM", () => {
    fs.mkdirSync(stopped, { recursive: true });
    child.kill("SIGKILL");
    process.exit(1);
  });
  fs.writeSync(control + 1, "S " + child.pid + " 134395200001234567\\n");
}
`;

/** The real job host on Windows, and elsewhere one that does as `options` say. */
const jobHostOf = Effect.fnUntraced(function* (options: JobHostOptions) {
  if (isWindowsHost) return yield* WindowsJobHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-job-host-" }), "host");
  yield* fs.writeFileString(host, jobHost(options), { mode: 0o755 });
  return Effect.succeed(host);
});

/** What launches a command into a job with a spawner, and the pipe the command holds. */
const commandInJob = Effect.fnUntraced(function* (options: JobHostOptions = {}) {
  yield* killsAsOnWindows;
  const host = yield* jobHostOf(options);
  const running = yield* processPipe;
  const command = ChildProcess.make(process.execPath, ["-e", holdsPipe, running.path], quiet);
  return {
    host,
    launch: ({ spawn }: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
      Effect.provideService(spawn(command), WindowsJobHost, host),
    running,
  };
});

/** A child in a job whose launch `spawner` makes, in a scope that ends with the test at the latest. */
const startInJob = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  options?: JobHostOptions,
) {
  const { host, launch, running } = yield* commandInJob(options);
  const scope = yield* Effect.acquireRelease(Scope.make(), Scope.close);
  const child = yield* Scope.provide(launch(spawner), scope);
  yield* running.started;
  return { child, host, running, scope };
});

/** An agent in a job, as the server starts them, with what its launchers start it through. */
const startAgentInJob = Effect.fnUntraced(function* (options?: JobHostOptions) {
  const launchers = yield* ChildProcessSpawner.ChildProcessSpawner;
  const jobStopped = yield* Deferred.make<void>();
  const spawner = endingWindowsTrees(
    ChildProcessSpawner.make((command) =>
      Effect.tap(launchers.spawn(command), () =>
        command._tag === "StandardCommand" && command.args[0] === "stop"
          ? Effect.addFinalizer(() => Deferred.succeed(jobStopped, undefined))
          : Effect.void,
      ),
    ),
    "win32",
  );
  const { child: agent, running, scope } = yield* startInJob(spawner, options);
  return { agent, jobStopped: Deferred.await(jobStopped), launchers, running, scope };
});

/** Runs `work` in the background and answers once it asked for a turn. */
const forkUntilAsked = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
  const asked = Promise.withResolvers<void>();
  const { take } = windowsStartTurns;
  using _take = vi.spyOn(windowsStartTurns, "take").mockImplementation((begin) => {
    take.call(windowsStartTurns, begin);
    asked.resolve();
  });
  const fiber = yield* Effect.forkScoped(work, { startImmediately: true });
  yield* Effect.promise(() => asked.promise);
  return fiber;
});

/** Runs a stop whose helper gets its turn only after the deadline around that stop. */
const stopPastDeadline = Effect.fnUntraced(function* <E, R>(stop: Effect.Effect<void, E, R>) {
  const endOther = yield* startElsewhere;
  const stopping = yield* forkUntilAsked(stop.pipe(timeoutProcessOption("1 second")));

  yield* TestClock.adjust("1 second");
  // A deadline that has passed hears the worker before it ends the stop.
  yield* WorkerProcessSpawner.__testing.settle;
  yield* afterMessages;
  assert.isUndefined(stopping.pollUnsafe());
  endOther();

  assert.isTrue(Option.isSome(yield* Fiber.join(stopping)));
});

/** Ends a child that reads its stdin, so its worker still serves it. */
const endThroughWorker = Effect.fnUntraced(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  yield* Stream.run(Stream.make(new Uint8Array(1)), child.stdin);
  assert.equal(yield* child.exitCode, 0);
});

describe("windowsStartTurns", () => {
  it.live.each(starters)(
    "$starter waits for a start on another thread while its worker serves running children",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const running = yield* spawn(node(untilStdin, readsStdin));
        const endOther = yield* startElsewhere;
        const waiting = yield* forkUntilAsked(spawn(node("", quiet)));

        yield* endThroughWorker(running);
        assert.isUndefined(waiting.pollUnsafe());

        endOther();
        const started = yield* Fiber.join(waiting);
        assert.equal(yield* started.exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  const startThenTakeTurn = Effect.gen(function* () {
    const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
    const events: Array<string> = [];

    yield* forkUntilAsked(
      Effect.tap(spawn(node("", quiet)), () => Effect.sync(() => events.push("reported"))),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) =>
          windowsStartTurns.take(() => {
            events.push("next begins");
            resolve();
            return undefined;
          }),
        ),
    );

    assert.deepEqual(events, ["reported", "next begins"]);
  }).pipe(Effect.scoped);

  // On Windows a command's job host starts it, and reports that once its own start is long over.
  it.live.skipIf(isWindowsHost)(
    "a git or other command is reported as started before the next start begins",
    () => startThenTakeTurn.pipe(Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.live("an agent is reported as started before the next start begins", () =>
    startThenTakeTurn.pipe(Effect.provide([agentsOn("win32"), layerLiftedProcessDeadlines])),
  );

  it.effect.each(starters)(
    "a deadline of $starter counts neither its starts nor those of a deadline inside it",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const started = yield* Deferred.make<void>();
        const endFirst = yield* startElsewhere;
        const lookup = spawn(node("", quiet)).pipe(
          Effect.flatMap(({ exitCode }) => exitCode),
          timeoutProcessOption("1 second"),
          Effect.map(Option.getOrThrow),
        );
        const endSecond = yield* Deferred.make<() => void>();
        const work = yield* forkUntilAsked(
          Effect.gen(function* () {
            yield* lookup;
            const end = yield* startElsewhere;
            yield* Deferred.succeed(endSecond, end);
            yield* spawn(node("", quiet));
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(Effect.scoped, timeoutProcessOption("2 seconds")),
        );

        yield* TestClock.adjust("3 minutes");
        endFirst();
        const end = yield* Deferred.await(endSecond);
        yield* TestClock.adjust("3 minutes");
        assert.isUndefined(work.pollUnsafe());
        end();
        yield* Deferred.await(started);

        yield* TestClock.adjust("1999 millis");
        assert.isUndefined(work.pollUnsafe());
        yield* TestClock.adjust("1 millis");
        assert.isTrue(Option.isNone(yield* Fiber.join(work)));
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.effect.each(starters)(
    "a deadline of $starter that runs does not wait for another turn",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const running = yield* spawn(node(untilStdin, readsStdin));
        const endOther = yield* startElsewhere;
        yield* forkUntilAsked(spawn(node("", quiet)));
        const exit = yield* Effect.forkScoped(
          running.exitCode.pipe(timeoutProcessOption("1 second")),
          { startImmediately: true },
        );

        yield* TestClock.adjust("1 second");

        assert.isTrue(Option.isNone(yield* Fiber.join(exit)));
        assert.isTrue(yield* running.isRunning);
        endOther();
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.effect.each(starters)(
    "a deadline of $starter waits for news from no worker but its own",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const expires = Effect.fnUntraced(function* <A, E>(work: Effect.Effect<A, E>) {
          const deadline = yield* Effect.forkScoped(work.pipe(timeoutProcessOption("1 second")), {
            startImmediately: true,
          });
          yield* TestClock.adjust("1 second");
          yield* afterMessages;
          return deadline.pollUnsafe() !== undefined;
        });
        const pass = yield* pausedStartLimit;
        const { begun } = yield* hang;
        const runBesideHungStart = Effect.gen(function* () {
          const running = yield* spawn(node(untilStdin));
          yield* Effect.forkScoped(Effect.exit(spawn(hangs)), { startImmediately: true });
          yield* begun;
          return running;
        });

        const first = yield* runBesideHungStart;
        assert.isTrue(yield* expires(Effect.never));
        const waits = [
          first.exitCode,
          first.exitCode.pipe(timeoutProcessOption("1 hour")),
          Stream.runDrain(first.stdout),
        ];
        assert.deepEqual(yield* Effect.forEach(waits, expires), [false, false, false]);

        yield* pass(60);
        const second = yield* runBesideHungStart;
        assert.isTrue(yield* expires(first.exitCode));
        assert.isFalse(yield* expires(second.exitCode));
        assert.isFalse(yield* expires(second.kill()));
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  /** A child is told to answer, and says that it has, past the worker that started it. */
  const makeAnswering = Effect.gen(function* () {
    const connected = yield* Deferred.make<NodeNet.Socket>();
    const server = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = NodeNet.createServer((socket) =>
          Deferred.doneUnsafe(connected, Effect.succeed(socket)),
        );
        await NodeEvents.EventEmitter.once(server.listen(0, "127.0.0.1"), "listening");
        return server;
      }),
      (server) => Effect.sync(() => server.close()),
    );
    const { port } = server.address() as NodeNet.AddressInfo;
    return {
      script: `const socket = require("node:net").connect(${port}, "127.0.0.1");
        socket.once("data", () => process.stdout.write("answer", () => socket.end()));`,
      isRunning: Deferred.await(connected),
      answer: Effect.flatMap(Deferred.await(connected), (socket) =>
        Effect.promise(async () => {
          socket.resume().write("answer");
          await NodeEvents.EventEmitter.once(socket, "end");
        }),
      ),
    };
  });

  /** `wait` ends with a child's answer, which its worker holds back past the deadline. */
  const hearsLateAnswer = Effect.fnUntraced(function* <A, E>(options: {
    readonly answer: Effect.Effect<void>;
    readonly wait: Fiber.Fiber<A, E>;
    readonly startAnother: Effect.Effect<unknown, never, Scope.Scope>;
    readonly limit: Duration.Input;
  }) {
    const { begun, end } = yield* hang;
    yield* Effect.forkScoped(options.startAnother, { startImmediately: true });
    yield* begun;
    yield* options.answer;

    yield* TestClock.adjust(options.limit);
    yield* afterMessages;
    assert.isUndefined(options.wait.pollUnsafe());

    // Its worker takes a second more, so the deadline lets what comes with that settle.
    yield* TestClock.adjust("1 second");
    yield* end;
    return yield* Fiber.join(options.wait);
  });

  it.effect.each(starters)(
    "a deadline returns what $starter wrote while its worker started another process",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { answer, isRunning, script } = yield* makeAnswering;
        const child = yield* spawn(node(script, { stdin: "ignore", stderr: "ignore" }));
        yield* isRunning;
        const wait = yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.runHead,
            timeoutProcessOption("1 second"),
            Effect.map(Option.flatten),
          ),
          { startImmediately: true },
        );

        const heard = yield* hearsLateAnswer({
          answer,
          wait,
          startAnother: Effect.exit(spawn(hangs)),
          limit: "1 second",
        });

        assert.deepEqual(heard, Option.some("answer"));
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  const startHangingAgent = Effect.sync(() => {
    SpawnWorker.spawnPiped(process.execPath, ["-e", "", "hangs"], {}).on("error", () => {});
  });

  type ClaudeChild = ReturnType<
    NonNullable<NonNullable<Parameters<typeof claudeQuery>[0]["options"]>["spawnClaudeCodeProcess"]>
  >;

  /** The check of a Claude account, whose Claude runs `script` and has answered once `answered` ends. */
  const checkClaude = (
    script: string,
    answered: (child: ClaudeChild, signal: AbortSignal) => Promise<unknown>,
  ) =>
    Effect.suspend(() => {
      vi.mocked(claudeQuery).mockImplementationOnce(({ options }) => {
        const { signal } = options!.abortController!;
        const child = options!.spawnClaudeCodeProcess!({
          command: process.execPath,
          args: ["-e", script],
          env: {},
          signal,
        });
        return {
          initializationResult: async () => {
            await answered(child, signal);
            return { account: { email: "dev@example.com", tokenSource: "oauth" }, commands: [] };
          },
        } as unknown as ReturnType<typeof claudeQuery>;
      });
      return probeClaudeCapabilities(
        decodeClaudeSettings({ binaryPath: process.execPath }),
        {},
        undefined,
        false,
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "win32"));

  it.effect("the check of a Claude account hears an answer that another start held back", () =>
    Effect.gen(function* () {
      const { answer, isRunning, script } = yield* makeAnswering;
      const wait = yield* Effect.forkScoped(
        checkClaude(script, ({ stdout }) => NodeEvents.EventEmitter.once(stdout, "data")),
        { startImmediately: true },
      );
      yield* isRunning;

      const heard = yield* hearsLateAnswer({
        answer,
        wait,
        startAnother: startHangingAgent,
        limit: "25 seconds",
      });

      assert.include(heard, { email: "dev@example.com" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(
    starters.flatMap((starter) => [
      { ...starter, part: "all", startsInside: true },
      { ...starter, part: "the end", startsInside: false },
    ]),
  )(
    "a deadline around $part of $starter hears its exit while its worker started another process",
    ({ spawner, startsInside }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { answer, isRunning, script } = yield* makeAnswering;
        const scope = yield* Scope.fork(yield* Effect.scope);
        const answered = yield* Deferred.make<void>();
        const start = spawn(node(script, quiet)).pipe(Scope.provide(scope));
        const end = Effect.andThen(Deferred.await(answered), Scope.close(scope, Exit.void));
        // As Git's and the process runner's do, a start before the deadline had its own.
        if (!startsInside) yield* timeoutProcessOption("1 hour")(start);
        const wait = yield* Effect.forkScoped(
          Effect.andThen(startsInside ? start : Effect.void, end).pipe(
            Effect.as("ended"),
            timeoutProcessOption("1 second"),
          ),
          { startImmediately: true },
        );
        yield* isRunning;

        const heard = yield* hearsLateAnswer({
          answer: Effect.andThen(answer, Deferred.succeed(answered, undefined)),
          wait,
          startAnother: Effect.exit(spawn(hangs)),
          limit: "1 second",
        });

        assert.deepEqual(heard, Option.some("ended"));
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  /**
   * The server's thread is blocked for 30 s while it hands the next start over, which has begun by
   * then. Answers what lets more time pass.
   */
  const stallHandover = Effect.gen(function* () {
    yield* pausedStartLimit;
    let now = 0n;
    const pass = (seconds: number, fireTimers: (fire: () => void) => void) => {
      const ms = Math.round(seconds * 1_000);
      now += BigInt(ms) * 1_000_000n;
      fireTimers(() => vi.advanceTimersByTime(ms));
    };
    const { take } = windowsStartTurns;
    yield* Effect.acquireRelease(
      Effect.sync(() => [
        vi.spyOn(process.hrtime, "bigint").mockImplementation(() => now),
        vi.spyOn(windowsStartTurns, "take").mockImplementationOnce((begin) => {
          take.call(windowsStartTurns, begin);
          // Timers that come due meanwhile fire once the thread is free.
          pass(30, setImmediate);
        }),
      ]),
      (spies) => Effect.sync(() => spies.forEach((spy) => spy.mockRestore())),
    );
    return (seconds: number) =>
      Effect.andThen(
        Effect.sync(() => pass(seconds, (fire) => fire())),
        afterMessages,
      );
  });

  interface LimitedStart {
    /** With what the limit asks the worker for before it ends the work. */
    readonly started: (hear: Effect.Effect<void>) => void;
    readonly ended: () => void;
  }
  // Effect waits for the end of a process group on the server's timers, which stand still here.
  const alone = node("", { ...quiet, detached: false });

  it.live.each([
    ...starters.flatMap(({ starter, spawner }) =>
      [Effect.void, afterMessages].map((before) => ({
        starter: `${starter} that starts ${before === Effect.void ? "at once" : "later"}`,
        run: ({ started, ended }: LimitedStart) =>
          Effect.gen(function* () {
            const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
            yield* before;
            yield* spawn(alone);
            started(Effect.void);
            return yield* Effect.onInterrupt(Effect.never, () => Effect.sync(ended));
          }).pipe(Effect.scoped, timeoutProcessOption("25 seconds"), Effect.provide(spawner)),
      })),
    ),
    {
      starter: "the check of a Claude account",
      run: ({ started, ended }: LimitedStart) =>
        checkClaude("", (process, signal) => {
          const child = process as unknown as ReturnType<typeof SpawnWorker.spawnPiped>;
          child.once("spawn", () => started(child.hear));
          signal.addEventListener("abort", ended);
          return new Promise(() => {});
        }).pipe(Effect.option, Effect.provide(NodeServices.layer)),
    },
  ])("the limit of $starter does not count a stall of the server in the start", ({ run }) =>
    Effect.gen(function* () {
      const pass = yield* stallHandover;
      const started = Promise.withResolvers<Effect.Effect<void>>();
      const ended = vi.fn(() => started.resolve(Effect.void));
      yield* Effect.forkScoped(run({ started: started.resolve, ended }), {
        startImmediately: true,
      });
      const hear = yield* Effect.promise(() => started.promise);
      yield* afterMessages;
      const hasEnded = Effect.andThen(hear, afterMessages).pipe(
        Effect.map(() => ended.mock.calls.length > 0),
      );

      yield* pass(0.05);
      yield* pass(24.94);
      assert.isFalse(yield* hasEnded);
      yield* pass(0.01);
      assert.isTrue(yield* hasEnded);
    }).pipe(Effect.scoped, Effect.provide(layerLiftedProcessDeadlines)),
  );

  it.effect.each(starters)("a start that throws leaves the deadline of $starter", ({ spawner }) =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      using _take = vi.spyOn(windowsStartTurns, "take").mockImplementationOnce(() => {
        throw new Error("refused");
      });
      const failed = yield* Deferred.make<void>();
      const work = yield* Effect.forkScoped(
        Effect.exit(spawn(node("", quiet))).pipe(
          Effect.andThen(Deferred.succeed(failed, undefined)),
          Effect.andThen(Effect.never),
          Effect.scoped,
          timeoutProcessOption("1 second"),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(failed);

      yield* TestClock.adjust("1 second");

      assert.isTrue(Option.isNone(yield* Fiber.join(work)));
    }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  /** Runs an agent, and asks its launcher for news while that hangs in the start of another. */
  const hearInHungStart = Effect.fnUntraced(function* (script: string) {
    const agent = SpawnWorker.spawnPiped(process.execPath, ["-e", script], {});
    yield* Effect.promise(() => NodeEvents.EventEmitter.once(agent, "spawn"));
    const { begun, end } = yield* hang;
    yield* startHangingAgent;
    const worker = yield* begun;
    const heard = yield* Effect.forkScoped(agent.hear, { startImmediately: true });
    yield* afterMessages;
    assert.isUndefined(heard.pollUnsafe());
    return { agent, end, heard, worker };
  });

  it.live("an agent's launcher that is asked for news first tells what a start held back", () =>
    Effect.gen(function* () {
      const { answer, isRunning, script } = yield* makeAnswering;
      const { agent, end, heard } = yield* hearInHungStart(script);
      const told: Array<string> = [];
      agent.stdout.on("data", (data) => told.push(String(data)));
      yield* isRunning;
      yield* answer;

      yield* end;
      yield* Fiber.join(heard);

      assert.deepEqual(told, ["answer"]);
    }).pipe(Effect.scoped),
  );

  it.live("no news is awaited from an agent's launcher that hangs or has died", () =>
    Effect.gen(function* () {
      const pass = yield* pausedStartLimit;
      const untilClosed = "process.stdin.resume()";
      const givenUp = yield* hearInHungStart(untilClosed);
      yield* pass(60);
      yield* Fiber.join(givenUp.heard);
      yield* givenUp.agent.hear;

      const died = yield* hearInHungStart(untilClosed);
      yield* Effect.promise(() => died.worker.terminate());
      yield* Fiber.join(died.heard);
      yield* died.agent.hear;

      yield* givenUp.end;
      givenUp.agent.stdin.end();
    }).pipe(Effect.scoped),
  );

  it.live("an agent's launcher that hangs keeps nothing of those who no longer wait for it", () =>
    Effect.gen(function* () {
      const pass = yield* pausedStartLimit;
      const { agent, end } = yield* hearInHungStart("process.stdin.resume()");
      const waiting = Effect.fnUntraced(function* () {
        const heard = yield* Effect.forkChild(agent.hear, { startImmediately: true });
        return { left: Fiber.interrupt(heard), told: Fiber.join(heard), ref: new WeakRef(heard) };
      });
      const cancelled = yield* Effect.flatMap(waiting(), ({ left, ref }) => Effect.as(left, ref));
      const givenUp = yield* Effect.flatMap(waiting(), ({ told, ref }) =>
        Effect.as(Effect.andThen(pass(60), told), ref),
      );

      yield* afterMessages;
      collectGarbage();

      assert.deepEqual(
        [cancelled, givenUp].map((ref) => ref.deref()),
        [undefined, undefined],
      );
      yield* end;
      agent.stdin.end();
    }).pipe(Effect.scoped),
  );

  it.live("a hung start fails with all that waits for its worker, and the next gets another", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runner = yield* ProcessRunner.make();
      const scope = yield* Scope.make();
      const running = yield* spawner.spawn(node(untilStdin, readsStdin)).pipe(Scope.provide(scope));
      const pass = yield* pausedStartLimit;
      const { begun, end } = yield* hang;
      // The runner does not let its start be cut short when it has an `onSpawn`.
      const onSpawn = vi.fn();
      const hung = yield* Effect.forkScoped(
        Effect.flip(
          runner.run({
            command: hangs.command,
            args: ["-e", endless, "hangs"],
            timeout: "1 second",
            onSpawn,
          }),
        ),
        { startImmediately: true },
      );
      const worker = yield* begun;
      const left = NodeEvents.EventEmitter.once(worker, "exit");
      const stopping = yield* Effect.forkScoped(Effect.flip(running.kill()), {
        startImmediately: true,
      });
      const settling = yield* Effect.forkScoped(WorkerProcessSpawner.__testing.settle, {
        startImmediately: true,
      });
      const next = yield* forkUntilAsked(spawner.string(node("process.stdout.write('ok')")));

      yield* pass(59);
      assert.deepEqual(
        [hung, stopping, settling, next].map((fiber) => fiber.pollUnsafe()),
        [undefined, undefined, undefined, undefined],
      );
      yield* pass(1);

      assert.equal((yield* Fiber.join(hung))._tag, "ProcessSpawnError");
      assert.equal(onSpawn.mock.calls.length, 0);
      assert.include((yield* Fiber.join(stopping)).reason, { _tag: "TimedOut", method: "kill" });
      yield* Fiber.join(settling);
      assert.equal(yield* Fiber.join(next), "ok");
      // Nothing waits for that worker again.
      assert.include((yield* Effect.flip(running.kill())).reason, { _tag: "TimedOut" });
      yield* Scope.close(scope, Exit.void);

      // Once it comes back, it does what it was asked, ends its late child and leaves.
      yield* end;
      yield* Effect.exit(running.exitCode);
      yield* Effect.promise(() => left);
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, commands, layerLiftedProcessDeadlines]),
    ),
  );

  it.live("a hung start of an agent ends by itself, even where nothing may cut it short", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pass = yield* pausedStartLimit;
      const { begun, end } = yield* hang;
      const hung = yield* Effect.forkScoped(
        spawner.spawn(hangs).pipe(Effect.uninterruptible, Effect.flip),
        { startImmediately: true },
      );
      const worker = yield* begun;
      const left = NodeEvents.EventEmitter.once(worker, "exit");
      const next = yield* forkUntilAsked(spawner.string(node("process.stdout.write('ok')")));

      yield* pass(60);

      const { cause } = (yield* Fiber.join(hung)).reason;
      assert.include(String(cause), "launcher thread hangs in a process start");
      assert.equal(yield* Fiber.join(next), "ok");
      yield* end;
      yield* Effect.promise(() => left);
    }).pipe(Effect.scoped, Effect.provide(agentsOn("win32"))),
  );

  it.live("an agent whose launcher hangs in another start can still be stopped", () =>
    Effect.gen(function* () {
      const pool = new SpawnWorker.__testing.SpawnWorkerPool(yield* HostProcess.Platform);
      yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
      // On Windows this runs a process, so the agent can be stopped again before it is done.
      const { killTree } = pool;
      vi.spyOn(pool, "killTree").mockImplementation((root, done) =>
        killTree.call(pool, root, () => setImmediate(done)),
      );
      const events: Array<string> = [];
      const startAgent = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
        const agent = pool.spawn(process.execPath, ["-e", endless, ...args], { stdio: "ignore" });
        yield* Effect.addFinalizer(() => Effect.sync(() => agent.kill("SIGKILL")));
        return agent;
      });
      const runAgent = Effect.fnUntraced(function* (name: string) {
        const agent = yield* startAgent();
        agent.on("close", () => events.push(`${name} closes`));
        // The launcher takes the next start only once it is out of this one.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) =>
              agent.worker?.worker.on("message", ({ type }) => {
                if (type === "over") resolve();
              }),
            ),
        );
        return agent;
      });
      const before = yield* runAgent("one stopped before");
      const after = yield* runAgent("one stopped after");
      const pass = yield* pausedStartLimit;
      const { begun, end } = yield* hang;
      const hung = yield* startAgent("hangs");
      const failed = NodeEvents.EventEmitter.once(hung, "error");
      const worker = yield* begun;
      assert.strictEqual(before.worker?.worker, worker);
      const left = NodeEvents.EventEmitter.once(worker, "exit");
      using unref = vi.spyOn(worker, "unref");

      const beforeClosed = NodeEvents.EventEmitter.once(before, "close");
      before.kill();
      yield* pass(60);
      yield* Effect.promise(() => failed);
      yield* Effect.promise(() => beforeClosed);
      assert.isFalse(after.exited);

      const afterClosed = NodeEvents.EventEmitter.once(after, "close");
      after.kill();
      after.kill("SIGKILL");
      yield* Effect.promise(() => afterClosed);
      assert.deepEqual([before.signalCode, after.signalCode], ["SIGKILL", "SIGKILL"]);
      assert.notEqual(unref.mock.calls.length, 0);

      yield* end;
      yield* Effect.promise(() => left);
      assert.deepEqual(events, ["one stopped before closes", "one stopped after closes"]);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { ending: "a stop", close: false },
    { ending: "the close of its scope", close: true },
  ])(
    "$ending ends an agent whose launcher hangs in another start, without a start of its own",
    ({ close }) =>
      Effect.gen(function* () {
        const { agent, jobStopped, launchers, running, scope } = yield* startAgentInJob();
        const pass = yield* pausedStartLimit;
        const { begun, end } = yield* hang;
        yield* Effect.forkScoped(Effect.exit(launchers.spawn(hangs)), { startImmediately: true });
        const worker = yield* begun;
        const left = NodeEvents.EventEmitter.once(worker, "exit");

        const ending = yield* Effect.forkScoped(
          close ? Scope.close(scope, Exit.void) : agent.kill(),
          { startImmediately: true },
        );
        // Before the interrupt of a stop that would wait for the launcher.
        yield* Effect.addFinalizer(() => end);
        yield* pass(60);
        yield* running.ended;
        yield* jobStopped;
        yield* startElsewhere;
        yield* afterMessages;
        assert.isUndefined(ending.pollUnsafe());
        yield* pass(5);

        assert.isDefined(ending.pollUnsafe());
        yield* Fiber.join(ending);
        assert.isFalse(yield* agent.isRunning);
        yield* end;
        yield* Effect.promise(() => left);
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, agentsOn("win32"), layerLiftedProcessDeadlines]),
      ),
  );

  it.live.skipIf(isWindowsHost)(
    "a stop ends an agent whose launcher does not tell of its end",
    () =>
      Effect.gen(function* () {
        const { agent, jobStopped } = yield* startAgentInJob({ lingers: true });
        const pass = yield* pausedStartLimit;
        const launcher = threads.started.at(-1)!;
        const ending = yield* Effect.forkScoped(agent.kill(), { startImmediately: true });
        yield* jobStopped;
        const unheard = vi.spyOn(launcher, "emit").mockReturnValue(true);
        yield* Effect.addFinalizer(() => {
          unheard.mockRestore();
          return Effect.promise(() => launcher.terminate());
        });

        yield* pass(5);

        assert.isDefined(ending.pollUnsafe());
        yield* Fiber.join(ending);
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, agentsOn("win32"), layerLiftedProcessDeadlines]),
      ),
  );

  it.live.each([
    "after its pool closed",
    "before its pool closed",
    "as the last sibling closes in a closed pool",
    "as its launcher comes out of a start that hung",
  ] as const)("ends the launcher of an agent given up %s once that has read the kill", (when) =>
    Effect.gen(function* () {
      const pool = new SpawnWorker.__testing.SpawnWorkerPool("win32");
      yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
      const running = yield* processPipe;
      const agent = pool.spawn(process.execPath, ["-e", holdsPipe, running.path], {
        stdio: "ignore",
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => agent.kill("SIGKILL")));
      agent.job = { host: "job-host", name: "job", stopped: true };
      yield* running.started;
      const launcher = agent.worker!;
      const left = NodeEvents.EventEmitter.once(launcher.worker, "exit");

      const endedUnread = yield* Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            // Runs after all that the current event sets off, and before the launcher can answer.
            const look = () => queueMicrotask(() => resolve(launcher.closed));
            const giveUp = () => {
              agent.kill("SIGKILL");
              look();
            };
            if (when === "before its pool closed") giveUp();
            if (when === "as its launcher comes out of a start that hung") {
              const late = pool.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
              late.job = agent.job;
              // The launcher reports the child first and the end of the start after it.
              late.once("spawn", () => {
                launcher.hang(late);
                agent.kill("SIGKILL");
                pool.turns.take(() => {
                  look();
                  return undefined;
                });
              });
              return;
            }
            pool.close();
            if (when === "after its pool closed") giveUp();
            if (when === "as the last sibling closes in a closed pool") {
              pool.spawn(process.execPath, ["-e", ""], { stdio: "ignore" }).once("close", giveUp);
            }
          }),
      );

      assert.isFalse(endedUnread);
      yield* running.ended;
      yield* Effect.promise(() => left);
    }).pipe(Effect.scoped),
  );

  const inJobs = [
    { starter: "an agent", spawner: agentsOn("win32"), ending: true },
    { starter: "a command", spawner: commandsOn("win32"), ending: true },
    {
      starter: "a command without its tree's own stop",
      spawner: commandsOn("win32"),
      ending: false,
    },
  ];
  it.live.each(
    inJobs.flatMap((row) => [
      { ...row, stops: "two stops and the close of its scope at once", together: true },
      { ...row, stops: "two stops and then the close of its scope", together: false },
    ]),
  )("$stops start one stop helper for $starter", ({ spawner, ending, together }) =>
    Effect.gen(function* () {
      const starter = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { child, running, scope } = yield* startInJob(
        ending ? endingWindowsTrees(starter, "win32") : starter,
      );
      const helpers = yield* countStopHelpers;

      yield* Effect.all([child.kill(), child.kill(), Scope.close(scope, Exit.interrupt())], {
        concurrency: together ? "unbounded" : 1,
        discard: true,
      });

      yield* running.ended;
      assert.isFalse(yield* child.isRunning);
      assert.equal(helpers(), 1);
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, spawner, layerLiftedProcessDeadlines]),
    ),
  );

  it.effect.each(
    inJobs.slice(1).flatMap((row) => [
      { ...row, stop: "a stop", close: false },
      { ...row, stop: "the close of the scope", close: true },
    ]),
  )(
    "a deadline around $stop of $starter does not count the wait of its helper for a turn",
    ({ spawner, ending, close }) =>
      Effect.gen(function* () {
        const starter = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { child, running, scope } = yield* startInJob(
          ending ? endingWindowsTrees(starter, "win32") : starter,
        );

        yield* stopPastDeadline(close ? Scope.close(scope, Exit.void) : child.kill());

        yield* running.ended;
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, spawner, layerLiftedProcessDeadlines]),
      ),
  );

  const commandsInJobs = Layer.mergeAll(
    NodeServices.layer,
    commandsOn("win32"),
    layerLiftedProcessDeadlines,
  );

  describe("a command whose worker hangs in a start", () => {
    /** A command in a job whose worker hangs in a start that `work` makes, by default another one's. */
    const startThenHang = Effect.fnUntraced(function* ({
      ending = true,
      stopped = false,
      work,
    }: {
      /** A stop empties the job through another worker if need be. */
      readonly ending?: boolean;
      /** The command is stopped before the worker hangs. */
      readonly stopped?: boolean;
      readonly work?: (
        child: ChildProcessSpawner.ChildProcessHandle,
      ) => Effect.Effect<void, PlatformError.PlatformError>;
    } = {}) {
      const starter = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { host, ...started } = yield* startInJob(
        ending ? endingWindowsTrees(starter, "win32") : starter,
      );
      const helpers = yield* countStopHelpers;
      if (stopped) yield* started.child.kill();
      const pass = yield* pausedStartLimit;
      const { begun, end } = yield* hang;
      const hung = yield* Effect.forkScoped(
        Effect.exit(work?.(started.child) ?? starter.spawn(hangs)).pipe(
          Effect.provideService(WindowsJobHost, host),
        ),
        { startImmediately: true },
      );
      const worker = yield* begun;
      const left = NodeEvents.EventEmitter.once(worker, "exit");
      return {
        ...started,
        end,
        helpers,
        hung,
        /** The worker comes back, and leaves once nobody holds the command. */
        leaves: Effect.gen(function* () {
          yield* end;
          yield* Scope.close(started.scope, Exit.void);
          yield* Effect.promise(() => left);
        }),
        pass,
        worker,
      };
    });
    it.live.each([
      { stopped: "before", early: true },
      { stopped: "after", early: false },
    ])("ends by one stop helper when it is stopped $stopped that worker is given up", ({ early }) =>
      Effect.gen(function* () {
        const { child, helpers, leaves, pass, running, scope } = yield* startThenHang();
        const stop = Effect.forkScoped(child.kill(), { startImmediately: true });
        const stopping = early ? yield* stop : undefined;
        yield* pass(60);
        yield* Fiber.join(stopping ?? (yield* stop));
        yield* running.ended;

        const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void), {
          startImmediately: true,
        });
        yield* WorkerProcessSpawner.__testing.settle;
        assert.isDefined(closing.pollUnsafe());

        yield* leaves;
        assert.equal(helpers(), 1);
      }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live.each([
      { starter: "a command", ending: true },
      { starter: "a command without its tree's own stop", ending: false },
    ])(
      "ends another stop and the close of its scope at once when $starter was stopped before",
      ({ ending }) =>
        Effect.gen(function* () {
          const { child, end, helpers, scope } = yield* startThenHang({ ending, stopped: true });

          const stopping = yield* Effect.forkScoped(child.kill(), { startImmediately: true });
          const closing = yield* Effect.forkScoped(Scope.close(scope, Exit.void), {
            startImmediately: true,
          });
          // Before the interrupt of a stop that would wait for the worker.
          yield* Effect.addFinalizer(() => end);
          yield* afterMessages;

          assert.deepEqual([stopping.pollUnsafe(), closing.pollUnsafe()], [Exit.void, Exit.void]);
          assert.equal(helpers(), 1);
        }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live.each([
      { dies: "exits", die: (worker: NodeWorkerThreads.Worker) => worker.terminate() },
      {
        dies: "fails",
        die: async (worker: NodeWorkerThreads.Worker) =>
          void worker.emit("error", new Error("out of memory")),
      },
    ])("holds up no other start when that worker $dies while a stop helper waits", ({ die }) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { child, host, running } = yield* startInJob(spawner);
        const { begun } = yield* hang;
        const endOther = yield* startElsewhere;
        const hung = yield* forkUntilAsked(
          Effect.exit(Effect.provideService(spawner.spawn(hangs), WindowsJobHost, host)),
        );
        const stopping = yield* forkUntilAsked(Effect.exit(child.kill()));
        endOther();
        const worker = yield* begun;
        yield* Effect.addFinalizer(() => Effect.promise(() => worker.terminate()));

        yield* Effect.promise(() => die(worker));

        assert.isTrue(windowsStartTurns.idle);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(hung)));
        assert.isTrue(Exit.isFailure(yield* Fiber.join(stopping)));
        yield* Effect.promise(() => worker.terminate());
        yield* running.ended;
      }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live(
      "starts no second stop helper when its worker comes back before that of another has run",
      () =>
        Effect.gen(function* () {
          const { child, end, helpers, leaves, pass, running, worker } = yield* startThenHang();
          const stopping = yield* Effect.forkScoped(child.kill(), { startImmediately: true });
          const endOther = yield* startElsewhere;
          yield* pass(60);
          const back = new Promise<void>((resolve) =>
            worker.on("message", ({ type }) => {
              if (type === "over") resolve();
            }),
          );
          yield* end;
          yield* Effect.promise(() => back);
          assert.isUndefined(stopping.pollUnsafe());

          endOther();

          yield* Fiber.join(stopping);
          yield* running.ended;
          yield* leaves;
          assert.equal(helpers(), 1);
        }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live("ends by the stop helper of another worker when the start of its own hangs", () =>
      Effect.gen(function* () {
        const { child, helpers, hung, leaves, pass, running } = yield* startThenHang({
          work: ({ kill }) => {
            Atomics.store(threads.stall, 5, 1);
            return kill();
          },
        });

        yield* pass(60);

        assert.deepEqual(yield* Fiber.join(hung), Exit.void);
        yield* running.ended;
        yield* leaves;
        assert.isFalse(yield* child.isRunning);
        assert.equal(helpers(), 2);
      }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live("ends with its job host once its worker comes back, if nothing else stopped it", () =>
      Effect.gen(function* () {
        const { child, helpers, leaves, pass, running } = yield* startThenHang({ ending: false });
        const stopping = yield* Effect.forkScoped(Effect.flip(child.kill()), {
          startImmediately: true,
        });

        yield* pass(60);

        assert.include((yield* Fiber.join(stopping)).reason, { _tag: "TimedOut" });
        yield* leaves;
        yield* running.ended;
        assert.equal(helpers(), 0);
      }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );
  });

  it.live("a command whose caller leaves before it hears of the start ends with its job host", () =>
    Effect.gen(function* () {
      const { launch, running } = yield* commandInJob();
      const helpers = yield* countStopHelpers;
      const told = Promise.withResolvers<void>();
      const { emit } = NodeWorkerThreads.Worker.prototype;
      using _unheard = vi
        .spyOn(NodeWorkerThreads.Worker.prototype, "emit")
        .mockImplementation(function (this: NodeWorkerThreads.Worker, event, ...args) {
          if (args[0]?.type !== "spawned") return emit.call(this, event, ...args);
          told.resolve();
          return true;
        });
      const starting = yield* forkUntilAsked(
        launch(yield* ChildProcessSpawner.ChildProcessSpawner),
      );
      yield* running.started;
      yield* Effect.promise(() => told.promise);

      yield* Fiber.interrupt(starting);

      yield* running.ended;
      assert.equal(helpers(), 0);
    }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
  );

  describe.skipIf(isWindowsHost)("with a job host that fails", () => {
    it.live.each(inJobs.filter(({ ending }) => ending))(
      "a stop helper that failed gets one more for all stops of $starter",
      ({ spawner }) =>
        Effect.gen(function* () {
          const starter = yield* ChildProcessSpawner.ChildProcessSpawner;
          const { child, running, scope } = yield* startInJob(
            endingWindowsTrees(starter, "win32"),
            { refusesStop: true },
          );
          const helpers = yield* countStopHelpers;

          yield* Effect.all([child.kill(), child.kill()], { concurrency: "unbounded" });
          yield* Scope.close(scope, Exit.interrupt());

          yield* running.ended;
          assert.equal(helpers(), 2);
        }).pipe(
          Effect.scoped,
          Effect.provide([NodeServices.layer, spawner, layerLiftedProcessDeadlines]),
        ),
    );

    it.effect(
      "a stop that failed can run again, and does not count its wait for a turn either",
      () =>
        Effect.gen(function* () {
          const { child, running } = yield* startInJob(
            yield* ChildProcessSpawner.ChildProcessSpawner,
            { refusesStop: true },
          );
          const stop = child.kill();
          yield* Effect.flip(stop);

          yield* stopPastDeadline(stop);

          yield* running.ended;
        }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );

    it.live("a stop ends a command whose job host outlives its job", () =>
      Effect.gen(function* () {
        const { child, running } = yield* startInJob(
          yield* ChildProcessSpawner.ChildProcessSpawner,
          {
            lingers: true,
          },
        );

        yield* child.kill();

        yield* running.ended;
        assert.isFalse(yield* child.isRunning);
      }).pipe(Effect.scoped, Effect.provide(commandsInJobs)),
    );
  });

  it.live("a failed launch of an agent leaves nothing in its caller's scope", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const scope = yield* Scope.make();

      yield* Effect.flip(spawn(ChildProcess.make("t3-no-such-program"))).pipe(Scope.provide(scope));

      assert.equal(scope.state._tag, "Empty");
    }).pipe(Effect.scoped, Effect.provide([agentsOn("win32"), layerLiftedProcessDeadlines])),
  );

  it.live("an agent whose caller is cancelled while it starts ends at once", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawn(node(untilStdin, readsStdin));
      const told: Array<string> = [];
      threads.started.at(-1)!.prependListener("message", ({ type }) => told.push(type));
      const scope = yield* Scope.make();
      const endOther = yield* startElsewhere;
      const starting = yield* forkUntilAsked(
        spawn(node(endless, quiet)).pipe(Scope.provide(scope)),
      );

      const cancelled = yield* Effect.forkScoped(Fiber.interrupt(starting), {
        startImmediately: true,
      });
      endOther();
      yield* Fiber.join(cancelled);

      assert.includeMembers(told, ["spawn", "exit"]);
      assert.equal(scope.state._tag, "Empty");
    }).pipe(Effect.scoped, Effect.provide([agentsOn("win32"), layerLiftedProcessDeadlines])),
  );

  it.live.each([
    { stop: "waits for a start on another thread", script: "", waits: true, reports: [] },
    {
      stop: "hangs",
      script: "",
      waits: false,
      reports: [
        "Could not stop the process tree of 1: The process launcher thread hangs in a process start.",
      ],
    },
    {
      stop: "does not end",
      script: endless,
      waits: false,
      reports: ["Could not stop the process tree of 1: PowerShell did not finish within 30 s"],
    },
  ])("limits a process tree stop that $stop", ({ stop, script, waits, reports }) =>
    Effect.gen(function* () {
      const pool = new SpawnWorker.__testing.SpawnWorkerPool("win32");
      yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
      const { spawn } = pool;
      const started = Promise.withResolvers<void>();
      const stops: Array<ReturnType<typeof spawn>> = [];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => stops.forEach((child) => child.kill("SIGKILL"))),
      );
      vi.spyOn(pool, "spawn").mockImplementation((_command, _args, options) => {
        const child = spawn(process.execPath, ["-e", script, stop], options);
        stops.push(child.once("spawn", () => started.resolve()));
        return child;
      });
      const report = vi.spyOn(pool, "report").mockImplementation(() => {});
      const pass = yield* pausedStartLimit;
      const { begun } = yield* hang;
      const endOther = yield* startElsewhere;
      if (!waits) endOther();
      const created = { from: 0, to: 0 };
      const stopped = new Promise<void>((resolve) =>
        pool.killTree({ pid: 1, since: 0, created, ended: "running" }, resolve),
      );

      if (stop === "hangs") yield* begun;
      if (stop === "does not end") {
        yield* Effect.promise(() => started.promise);
        const endLater = yield* startElsewhere;
        yield* pass(59);
        assert.equal(report.mock.calls.length, 0);
        endLater();
      }
      yield* pass(waits ? 59 : 60);
      endOther();

      yield* Effect.promise(() => stopped);
      assert.deepEqual(
        report.mock.calls.map(([error]) => error.message),
        reports,
      );
    }).pipe(Effect.scoped),
  );

  it.live("a refused thread fails the launch of its agent alone", () =>
    Effect.gen(function* () {
      const pool = new SpawnWorker.__testing.SpawnWorkerPool("win32");
      yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
      // Its turn, and so its thread, can come after a start that an earlier test left under way.
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          threads.refused = true;
        }),
        () =>
          Effect.promise(async () => {
            const refused = pool.spawn(process.execPath, ["-e", ""], { stdio: "pipe" });
            const closed = new Promise((resolve) => refused.once("close", resolve));
            const [error] = await NodeEvents.EventEmitter.once(refused, "error");
            assert.include(String(error), "No thread for a worker");
            await closed;
          }),
        () =>
          Effect.sync(() => {
            threads.refused = false;
          }),
      );

      const next = pool.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      const [code] = yield* Effect.promise(() => NodeEvents.EventEmitter.once(next, "exit"));
      assert.equal(code, 0);
    }).pipe(Effect.scoped),
  );

  it.live.each(starters)("$starter starts after a worker died inside a start", ({ spawner }) =>
    Effect.gen(function* () {
      const { spawn, string } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { begun } = yield* hang;
      const died = yield* Effect.forkScoped(Effect.flip(spawn(hangs)), { startImmediately: true });
      const worker = yield* begun;

      yield* Effect.promise(() => worker.terminate());

      yield* Fiber.join(died);
      assert.equal(yield* string(node("process.stdout.write('ok')")), "ok");
    }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.live.runIf(isWindowsHost)("stopping a command waits for a start on another thread", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = node(untilStdin, readsStdin);
      const stopped = yield* spawn(command);
      const running = yield* spawn(command);
      const endOther = yield* startElsewhere;
      const stopping = yield* forkUntilAsked(stopped.kill());

      yield* endThroughWorker(running);
      assert.isTrue(yield* stopped.isRunning);

      endOther();
      yield* Fiber.join(stopping);
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.live.runIf(isWindowsHost)(
    "an agent that still runs does not hold a command's output open",
    () =>
      Effect.gen(function* () {
        const agentSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const commandSpawner = Context.get(
          yield* Layer.build(commands),
          ChildProcessSpawner.ChildProcessSpawner,
        );
        const startAgent = agentSpawner.spawn(
          node(untilStdin, { ...quiet, stdin: { stream: Stream.never } }),
        );
        // Both threads are up before the first round. A command reaches its worker a few
        // milliseconds after the call, so agents start one after another until one meets it.
        yield* startAgent;
        yield* commandSpawner.string(node(""));
        const startAgents = Effect.forEach(Array.from({ length: 5 }), () => startAgent, {
          discard: true,
        });
        for (let round = 0; round < 10; round++) {
          const [output] = yield* Effect.all(
            [commandSpawner.string(node("process.stdout.write('ok')")), startAgents],
            { concurrency: "unbounded" },
          ).pipe(Effect.scoped);
          assert.equal(output, "ok");
        }
      }).pipe(Effect.scoped, Effect.provide([agentsOn("win32"), layerLiftedProcessDeadlines])),
  );
});
