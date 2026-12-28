// @effect-diagnostics nodeBuiltinImport:off - holds the lock on real threads and starts real processes.
import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import type * as NodeTimers from "node:timers";
import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import * as SpawnWorker from "./SpawnWorker.ts";
import { freeWindowsSpawnLock, lockedSource, windowsSpawnLock } from "./windowsSpawnLock.ts";
import * as WorkerProcessSpawner from "./WorkerProcessSpawner.ts";

const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const node = (script: string, options?: ChildProcess.CommandOptions) =>
  ChildProcess.make(process.execPath, ["-e", script], options);
const untilStdin = "process.stdin.once('data', () => process.exit(0))";

const agents = SpawnWorker.layer.pipe(
  Layer.provide(NodeServices.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
);
const commands = WorkerProcessSpawner.layer.pipe(Layer.provide(NodeServices.layer));

/** Runs another thread with the lock until the scope ends. Answers with it after its first message. */
const runThread = (source: string, data: object = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const worker = new NodeWorkerThreads.Worker(source, {
        eval: true,
        workerData: { lock: windowsSpawnLock, ...data },
      });
      return {
        worker,
        threadId: worker.threadId,
        ready: NodeEvents.EventEmitter.once(worker, "message"),
      };
    }),
    ({ worker, threadId }) =>
      Effect.promise(async () => {
        await worker.terminate();
        freeWindowsSpawnLock(threadId);
      }),
  ).pipe(
    Effect.flatMap(({ worker, ready }) =>
      Effect.as(
        Effect.promise(() => ready),
        worker,
      ),
    ),
  );

/** Puts another thread inside a process start. Answers with the function that ends the start. */
const startElsewhere = Effect.gen(function* () {
  const over = new Int32Array(new SharedArrayBuffer(4));
  yield* runThread(
    `${lockedSource}
     const { parentPort, workerData: { over } } = require("node:worker_threads");
     whenAlone(() => {
       parentPort.postMessage("started");
       Atomics.wait(over, 0, 0);
     });`,
    { over },
  );
  return () => {
    Atomics.store(over, 0, 1);
    Atomics.notify(over, 0);
  };
});

/** Wakes the workers that wait for the lock and counts them. They wait again while it is held. */
const wakeWaiters = () => Atomics.notify(windowsSpawnLock, 0);

/** Ends a child that reads its stdin. Its exit shows that its worker has served all that came before. */
const endThroughWorker = Effect.fnUntraced(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  yield* Stream.run(Stream.make(new Uint8Array(1)), child.stdin);
  assert.equal(yield* child.exitCode, 0);
});

describe("windowsSpawnLock", () => {
  it.live.each([
    { starter: "a git or other command", spawner: commands },
    { starter: "an agent", spawner: agents },
  ])(
    "$starter waits for a start on another thread while its worker serves running children",
    ({ spawner }) =>
      Effect.gen(function* () {
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        const running = yield* spawn(node(untilStdin, { stdout: "ignore", stderr: "ignore" }));
        const endOther = yield* startElsewhere;
        const waiting = yield* Effect.forkScoped(spawn(node("", quiet)), {
          startImmediately: true,
        });
        // Runs before the interrupt of that fiber, which a blocked worker would never answer.
        yield* Effect.addFinalizer(() => Effect.sync(endOther));

        yield* endThroughWorker(running);
        assert.isUndefined(waiting.pollUnsafe());

        endOther();
        const started = yield* Fiber.join(waiting);
        assert.equal(yield* started.exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.live("the command worker waits once for all the commands it holds back", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const running = yield* Effect.forEach([1, 2, 3], () =>
        spawn(node(untilStdin, { stdout: "ignore", stderr: "ignore" })),
      );
      const endOther = yield* startElsewhere;
      yield* Effect.addFinalizer(() => Effect.sync(endOther));

      for (const child of running) {
        yield* Effect.forkScoped(spawn(node("", quiet)), { startImmediately: true });
        yield* endThroughWorker(child);
      }

      assert.equal(wakeWaiters(), 1);
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.live("a start that waited reports its child before its worker begins the next", () =>
    Effect.gen(function* () {
      const endOther = yield* startElsewhere;
      const worker = yield* runThread(
        `${lockedSource}
         const { parentPort } = require("node:worker_threads");
         const { spawn } = require("node:child_process");
         parentPort.on("message", () => {});
         const events = [];
         const start = (name) =>
           whenAlone(() => {
             events.push(name + " begins");
             spawn(process.execPath, ["-e", ""]).on("spawn", () => {
               events.push(name + " is reported");
               if (events.length === 4) parentPort.postMessage(events);
             });
           });
         start("first");
         start("second");
         parentPort.postMessage("both wait");`,
      );
      const events = NodeEvents.EventEmitter.once(worker, "message");

      endOther();

      assert.deepEqual(yield* Effect.promise(() => events), [
        ["first begins", "first is reported", "second begins", "second is reported"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("a process tree stop does not lose its time to a start on another thread", () =>
    Effect.gen(function* () {
      const pool = new SpawnWorker.__testing.SpawnWorkerPool("win32");
      yield* Effect.addFinalizer(() => Effect.sync(() => pool.close()));
      const { spawn } = pool;
      vi.spyOn(pool, "spawn").mockImplementation((_command, _args, options) =>
        spawn(process.execPath, ["-e", ""], options),
      );
      const report = vi.spyOn(pool, "report").mockImplementation(() => {});
      const endOther = yield* startElsewhere;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({ toFake: ["setTimeout"] });
          // The fake clock leaves node:timers alone, which the stop's deadline uses.
          const nodeTimers: typeof NodeTimers = NodeModule.createRequire(import.meta.url)(
            "node:timers",
          );
          const nodeTimeouts = vi
            .spyOn(nodeTimers, "setTimeout")
            .mockImplementation(globalThis.setTimeout);
          NodeModule.syncBuiltinESMExports();
          return nodeTimeouts;
        }),
        (nodeTimeouts) =>
          Effect.sync(() => {
            nodeTimeouts.mockRestore();
            NodeModule.syncBuiltinESMExports();
            vi.useRealTimers();
          }),
      );
      const created = { from: 0, to: 0 };
      const stopped = new Promise<void>((resolve) =>
        pool.killTree({ pid: 1, since: 0, created, ended: "running" }, resolve),
      );

      vi.advanceTimersByTime(60_000);
      endOther();

      yield* Effect.promise(() => stopped);
      assert.deepEqual(report.mock.calls, []);
    }).pipe(Effect.scoped),
  );

  it.live("a command starts after the command worker died inside a start", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* Effect.gen(function* () {
        const starts = yield* WorkerProcessSpawner.__testing.slowStarts(Infinity);
        yield* Effect.forkScoped(spawner.spawn(node("", quiet)), { startImmediately: true });
        yield* starts.reached;
        yield* WorkerProcessSpawner.__testing.stopWorker;
      }).pipe(Effect.scoped);

      const output = yield* spawner.string(node("process.stdout.write('ok')"));

      assert.equal(output, "ok");
    }).pipe(Effect.scoped, Effect.provide([commands, layerLiftedProcessDeadlines])),
  );

  it.live.runIf(isWindowsHost)("stopping a command waits for a start on another thread", () =>
    Effect.gen(function* () {
      const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = node(untilStdin, { stdout: "ignore", stderr: "ignore" });
      const stopped = yield* spawn(command);
      const running = yield* spawn(command);
      const endOther = yield* startElsewhere;
      yield* Effect.addFinalizer(() => Effect.sync(endOther));
      const stopping = yield* Effect.forkScoped(stopped.kill(), { startImmediately: true });

      yield* endThroughWorker(running);
      assert.equal(wakeWaiters(), 1);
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
      }).pipe(Effect.scoped, Effect.provide([agents, layerLiftedProcessDeadlines])),
  );
});
