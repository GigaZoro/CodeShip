// @effect-diagnostics nodeBuiltinImport:off -- Reads back the real file the log layer writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeFixtureDirectory } from "../testUtils/fixtureDirectory.ts";
import { recordSyncDiskCalls } from "../testUtils/syncDiskCalls.ts";
import * as EventLoopMonitor from "./EventLoopMonitor.ts";

// A stall of S shows as a gap of up to S + 1 s, the gap timer's interval.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxMs: 5_950,
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxMs: 600_000,
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
  });

  it.effect("logs a stall that the sample itself was waiting behind", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeFixtureDirectory({ prefix: "t3-event-loop-" });
      const { calls, logFile } = yield* Effect.gen(function* () {
        const { serverTracePath } = yield* ServerConfig.ServerConfig;
        const logFile = NodePath.join(
          NodePath.dirname(serverTracePath),
          "event-loop-stalls.ndjson",
        );
        const calls = yield* recordSyncDiskCalls(logFile);
        // The first sample only warms up.
        yield* TestClock.adjust("30 seconds");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_500);
        yield* TestClock.adjust("30 seconds");
        return { calls, logFile };
      }).pipe(
        Effect.provide(
          EventLoopMonitor.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );

      assert.deepEqual(calls, []);
      const lines = NodeFS.readFileSync(logFile, "utf8").trim().split("\n");
      assert.lengthOf(lines, 1);
      assert.isAtLeast(JSON.parse(lines[0]!).delayMaxMs, 2_500);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops the server even when the disk never finishes a stall line", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* makeFixtureDirectory({ prefix: "t3-event-loop-" });
      const writing = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      yield* Layer.build(
        EventLoopMonitor.layerWith(Effect.succeed(Effect.succeed(stalled)), {
          filePath: NodePath.join(directory, "event-loop-stalls.ndjson"),
          maxBytes: 1024,
        }),
      ).pipe(
        Scope.provide(scope),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: () => Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      );
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(writing);

      const stopping = yield* Scope.close(scope, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(stopping);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
