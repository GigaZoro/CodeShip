// @effect-diagnostics nodeBuiltinImport:off - holds the lock on real threads and starts real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";
import * as SpawnWorker from "./SpawnWorker.ts";
import {
  __testing,
  freeWindowsSpawnLock,
  joinWindowsSpawnLock,
  lockedSource,
} from "./windowsSpawnLock.ts";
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

/** A process of the server's own thread, ended with the scope. */
const startOnServerThread = (script: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(process.execPath, ["-e", script], {
        stdio: ["pipe", "ignore", "ignore"],
      }),
    ),
    (child) => Effect.sync(() => child.kill()),
  );

/** Another thread with the lock, ended with the scope. Answers with the messages it posts, in order. */
const startThread = (source: string, data: object = {}) =>
  Effect.gen(function* () {
    const messages = yield* Queue.unbounded<unknown>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const worker = new NodeWorkerThreads.Worker(source, {
          eval: true,
          workerData: { lock: joinWindowsSpawnLock(), ...data },
        });
        worker.on("message", (message) => Queue.offerUnsafe(messages, message));
        return { worker, threadId: worker.threadId };
      }),
      ({ worker, threadId }) =>
        Effect.promise(async () => {
          await worker.terminate();
          freeWindowsSpawnLock(threadId);
        }),
    );
    return Queue.take(messages);
  });

/**
 * A thread inside a process start, which lasts until the test ends it or, unless it is `stuck`,
 * until the server's own thread waits for it. The thread wants to start another right after it.
 */
const startElsewhere = (options: { readonly stuck: boolean } = { stuck: false }) =>
  Effect.gen(function* () {
    const over = new Int32Array(new SharedArrayBuffer(4));
    const message = yield* startThread(
      `${lockedSource}
       const { parentPort, workerData: { over, stuck } } = require("node:worker_threads");
       parentPort.on("message", () => {});
       const serverWaits = () => (Atomics.load(lock, 0) & ${__testing.SERVER}) !== 0;
       whenAlone(() => {
         parentPort.postMessage("started");
         while (Atomics.load(over, 0) === 0 && (stuck || !serverWaits())) Atomics.wait(over, 0, 0, 5);
         // Long enough that a server which does not wait has started its process by now.
         if (serverWaits()) Atomics.wait(over, 0, 0, 300);
         Atomics.store(over, 0, 1);
       });
       whenAlone(() => parentPort.postMessage(serverWaits() ? "before the server" : "after the server"));`,
      { over, ...options },
    );
    assert.equal(yield* message, "started");
    return {
      isOver: () => Atomics.load(over, 0) === 1,
      end: () => void Atomics.store(over, 0, 1),
      nextStart: message,
    };
  });

/** Waits until some thread is inside a process start. */
const anyStart = Effect.flatten(
  startThread(
    `const { parentPort, workerData: { lock } } = require("node:worker_threads");
     const nap = new Int32Array(new SharedArrayBuffer(4));
     while (Atomics.load(lock, 0) === 0) Atomics.wait(nap, 0, 0, 5);
     parentPort.postMessage("started");`,
  ),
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
        const other = yield* startElsewhere();
        const waiting = yield* Effect.forkScoped(spawn(node("", quiet)), {
          startImmediately: true,
        });
        // Runs before the interrupt of that fiber, which a blocked worker would never answer.
        yield* Effect.addFinalizer(() => Effect.sync(other.end));

        yield* Stream.run(Stream.make(new Uint8Array(1)), running.stdin);
        assert.equal(yield* running.exitCode, 0);
        assert.isUndefined(waiting.pollUnsafe());

        other.end();
        const started = yield* Fiber.join(waiting);
        assert.equal(yield* started.exitCode, 0);
      }).pipe(Effect.scoped, Effect.provide([spawner, layerLiftedProcessDeadlines])),
  );

  it.live("the server's own thread waits only for the start in progress", () =>
    Effect.gen(function* () {
      const other = yield* startElsewhere();

      yield* startOnServerThread("");

      assert.isTrue(other.isOver());
      assert.equal(yield* other.nextStart, "after the server");
    }).pipe(Effect.scoped, Effect.provide(layerLiftedProcessDeadlines)),
  );

  it.live("the server's own thread fails its start when the one in progress takes too long", () =>
    Effect.gen(function* () {
      const other = yield* startElsewhere({ stuck: true });

      const error = yield* Effect.gen(function* () {
        yield* __testing.startLimit(50);
        const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* Effect.flip(spawn(node("", quiet)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

      assert.include(
        String(error.cause),
        "Windows did not finish starting another process within 0.05 s",
      );
      assert.isFalse(other.isOver());
      other.end();
      const child = yield* startOnServerThread("");
      assert.isDefined(child.pid);
    }).pipe(Effect.scoped, Effect.provide(layerLiftedProcessDeadlines)),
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

  describe.runIf(isWindowsHost)("beside a git or other command", () => {
    const startAgent = Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.spawn(node(untilStdin, { ...quiet, stdin: { stream: Stream.never } }));
    });
    it.live.each([
      { starter: "an agent", startSibling: startAgent },
      {
        starter: "a process of the server's own thread",
        startSibling: startOnServerThread(untilStdin),
      },
    ])("$starter that still runs does not hold the command's output open", ({ startSibling }) =>
      Effect.gen(function* () {
        const spawner = Context.get(
          yield* Layer.build(commands),
          ChildProcessSpawner.ChildProcessSpawner,
        );
        // Both threads are up before the first round. A command reaches its worker a few
        // milliseconds after the call, so siblings start one after another until one meets it.
        yield* startSibling;
        yield* spawner.string(node(""));
        const startSiblings = Effect.forEach(
          Array.from({ length: 5 }),
          () => Effect.andThen(Effect.yieldNow, startSibling),
          { discard: true },
        );
        for (let round = 0; round < 10; round++) {
          const [output] = yield* Effect.all(
            [spawner.string(node("process.stdout.write('ok')")), startSiblings],
            { concurrency: "unbounded" },
          ).pipe(Effect.scoped);
          assert.equal(output, "ok");
        }
      }).pipe(Effect.scoped, Effect.provide([agents, layerLiftedProcessDeadlines])),
    );
  });
});
