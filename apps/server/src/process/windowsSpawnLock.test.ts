// @effect-diagnostics nodeBuiltinImport:off - holds the lock on real threads and starts real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SpawnWorker from "./SpawnWorker.ts";
import { freeWindowsSpawnLock, joinWindowsSpawnLock, lockedSource } from "./windowsSpawnLock.ts";
import * as WorkerProcessSpawner from "./WorkerProcessSpawner.ts";

const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const node = (script: string, options?: ChildProcess.CommandOptions) =>
  ChildProcess.make(process.execPath, ["-e", script], options);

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

/** A thread in the middle of a process start that takes `holdMs`; returns once it has the lock. */
const startElsewhere = (holdMs: number) =>
  Effect.gen(function* () {
    const over = new Int32Array(new SharedArrayBuffer(4));
    const worker = new NodeWorkerThreads.Worker(
      `${lockedSource}
       const { parentPort, workerData: { over, holdMs } } = require("node:worker_threads");
       locked(() => {
         parentPort.postMessage("starting");
         Atomics.wait(over, 0, 0, holdMs);
         Atomics.store(over, 0, 1);
       });`,
      { eval: true, workerData: { lock: joinWindowsSpawnLock(), over, holdMs } },
    );
    const { threadId } = worker;
    const end = Effect.promise(async () => {
      await worker.terminate();
      freeWindowsSpawnLock(threadId);
    });
    yield* Effect.addFinalizer(() => end);
    yield* Effect.promise(() => new Promise((resolve) => worker.once("message", resolve)));
    return { isOver: () => Atomics.load(over, 0) === 1, end };
  });

describe("windowsSpawnLock", () => {
  it.live.each([
    { starter: "a git or other command", start: Effect.provide(node("", quiet), commands) },
    { starter: "an agent", start: Effect.provide(node("", quiet), agents) },
    { starter: "the server's own thread", start: startOnServerThread("") },
  ])("$starter starts after the start in progress on another thread", ({ start }) =>
    Effect.gen(function* () {
      const other = yield* startElsewhere(500);

      yield* start;

      assert.isTrue(other.isOver());
    }).pipe(Effect.scoped),
  );

  it.live("the server's own thread stops waiting for a start that takes too long", () =>
    Effect.gen(function* () {
      const other = yield* startElsewhere(10_000);

      const child = yield* startOnServerThread("");

      assert.isDefined(child.pid);
      assert.isFalse(other.isOver());
    }).pipe(Effect.scoped),
  );

  it.live("a command starts after the command worker died in the middle of a start", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        yield* WorkerProcessSpawner.__testing.slowStarts(60_000);
        yield* node("", quiet).pipe(Effect.timeoutOption("1 second"));
        yield* WorkerProcessSpawner.__testing.stopWorker;
      }).pipe(Effect.scoped);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const output = yield* spawner.string(node("process.stdout.write('ok')"));

      assert.equal(output, "ok");
    }).pipe(Effect.scoped, Effect.provide(commands)),
  );

  describe.runIf(isWindowsHost)("beside a git or other command", () => {
    const untilStdin = "process.stdin.once('data', () => process.exit(0))";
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
      }).pipe(Effect.scoped, Effect.provide(agents)),
    );
  });
});
