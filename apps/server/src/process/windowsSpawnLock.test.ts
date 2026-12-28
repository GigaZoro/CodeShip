// @effect-diagnostics nodeBuiltinImport:off - holds the lock on real threads and starts real processes.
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

/** Runs another thread with the lock until the scope ends, and waits for its first message. */
const runThread = (source: string, data: object = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const worker = new NodeWorkerThreads.Worker(source, {
        eval: true,
        workerData: { lock: windowsSpawnLock, ...data },
      });
      const message = new Promise((resolve) => worker.once("message", resolve));
      return { worker, threadId: worker.threadId, message };
    }),
    ({ worker, threadId }) =>
      Effect.promise(async () => {
        await worker.terminate();
        freeWindowsSpawnLock(threadId);
      }),
  ).pipe(Effect.flatMap(({ message }) => Effect.promise(() => message)));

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

/** Waits until some thread is inside a process start. */
const anyStart = runThread(
  `const { parentPort, workerData: { lock } } = require("node:worker_threads");
   const nap = new Int32Array(new SharedArrayBuffer(4));
   while (Atomics.load(lock, 0) === 0) Atomics.wait(nap, 0, 0, 5);
   parentPort.postMessage("started");`,
);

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

        yield* Stream.run(Stream.make(new Uint8Array(1)), running.stdin);
        assert.equal(yield* running.exitCode, 0);
        assert.isUndefined(waiting.pollUnsafe());

        endOther();
        const started = yield* Fiber.join(waiting);
        assert.equal(yield* started.exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.live("a command starts after the command worker died inside a start", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* Effect.gen(function* () {
        yield* WorkerProcessSpawner.__testing.slowStarts(Infinity);
        yield* Effect.forkScoped(spawner.spawn(node("", quiet)), { startImmediately: true });
        yield* anyStart;
        yield* WorkerProcessSpawner.__testing.stopWorker;
      }).pipe(Effect.scoped);

      const output = yield* spawner.string(node("process.stdout.write('ok')"));

      assert.equal(output, "ok");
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
