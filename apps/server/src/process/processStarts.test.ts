// @effect-diagnostics nodeBuiltinImport:off - blocks real worker threads inside real process starts.
import * as NodeEvents from "node:events";
import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsStartTurns } from "@t3tools/shared/processStartTurns";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import {
  afterMessages,
  pausedStartLimit,
  startElsewhere,
} from "@t3tools/shared/testing/processStarts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import { timeoutProcessOption } from "./processDeadline.ts";
import * as SpawnWorker from "./SpawnWorker.ts";
import * as WorkerProcessSpawner from "./WorkerProcessSpawner.ts";

const threads = vi.hoisted(() => ({
  started: [] as Array<NodeWorkerThreads.Worker>,
  refused: false,
  /** 1 lets the starts that hang go on; the thread that hung last; how many starts hung so far. */
  stall: new Int32Array(new SharedArrayBuffer(12)),
}));

// A worker blocks inside each start whose command has the argument "hangs", as CreateProcessW can.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const preamble = `{
    const { threadId, workerData: stall } = require("node:worker_threads");
    const childProcess = require("node:child_process");
    const { spawn } = childProcess;
    childProcess.spawn = (command, args, options) => {
      if (args.includes("hangs")) {
        Atomics.store(stall, 1, threadId);
        Atomics.add(stall, 2, 1);
        Atomics.notify(stall, 2);
        Atomics.wait(stall, 0, 0);
      }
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

const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const readsStdin = { ...quiet, stdin: "pipe" } as const;
const node = (script: string, options?: ChildProcess.CommandOptions) =>
  ChildProcess.make(process.execPath, ["-e", script], options);
const untilStdin = "process.stdin.once('data', () => process.exit(0))";
const endless = "setInterval(() => {}, 1e9)";
const hangs = ChildProcess.make(process.execPath, ["-e", endless, "hangs"], quiet);

const agentsOn = (platform: NodeJS.Platform) =>
  SpawnWorker.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
  );
const commands = WorkerProcessSpawner.layer.pipe(Layer.provide(NodeServices.layer));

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

/** Ends a child that reads its stdin, so its worker still serves it. */
const endThroughWorker = Effect.fnUntraced(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  yield* Stream.run(Stream.make(new Uint8Array(1)), child.stdin);
  assert.equal(yield* child.exitCode, 0);
});

describe("windowsStartTurns", () => {
  it.live.each([
    { starter: "a git or other command", spawner: commands },
    { starter: "an agent", spawner: agentsOn("win32") },
  ])(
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

  it.effect("a deadline counts neither its starts nor those of a deadline inside it", () =>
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
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.effect("a running command's deadline does not wait for another command's turn", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const running = yield* spawn(node(untilStdin, readsStdin));
      yield* startElsewhere;
      yield* forkUntilAsked(spawn(node("", quiet)));
      const exit = yield* Effect.forkScoped(
        running.exitCode.pipe(timeoutProcessOption("1 second")),
        { startImmediately: true },
      );

      yield* TestClock.adjust("1 second");

      assert.isTrue(Option.isNone(yield* Fiber.join(exit)));
      assert.isTrue(yield* running.isRunning);
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.effect("a deadline waits for news from no worker but its own", () =>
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
        first.kill(),
      ];
      assert.deepEqual(yield* Effect.forEach(waits, expires), [false, false, false, false]);

      yield* pass(60);
      const second = yield* runBesideHungStart;
      assert.isTrue(yield* expires(first.exitCode));
      assert.isFalse(yield* expires(second.exitCode));
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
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
      const refused = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          threads.refused = true;
        }),
        () => Effect.sync(() => pool.spawn(process.execPath, ["-e", ""], { stdio: "pipe" })),
        () =>
          Effect.sync(() => {
            threads.refused = false;
          }),
      );
      const closed = new Promise((resolve) => refused.once("close", resolve));
      const [error] = yield* Effect.promise(() => NodeEvents.EventEmitter.once(refused, "error"));
      assert.include(String(error), "No thread for a worker");
      yield* Effect.promise(() => closed);

      const next = pool.spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      const [code] = yield* Effect.promise(() => NodeEvents.EventEmitter.once(next, "exit"));
      assert.equal(code, 0);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { starter: "a command", spawner: commands },
    { starter: "an agent", spawner: agentsOn("win32") },
  ])("$starter starts after a worker died inside a start", ({ spawner }) =>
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
