import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import { beforeStart } from "@t3tools/shared/protectedStart";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { ignoringSigterm, processPipe } from "@t3tools/shared/testing/leftoverChild";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";
import {
  make,
  requestProcessTable,
  commitCollectionControlUpdate,
  synchronizeCollectionControlOnStart,
} from "./NativeTelemetryClient.ts";

const basePower: HostPowerSnapshot = {
  source: "electron-main",
  idle: "false",
  idleSeconds: 0,
  locked: "false",
  suspended: false,
  onBattery: "false",
  lowPowerMode: "false",
  thermalState: "nominal",
  stale: false,
  updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"),
};

describe("commitCollectionControlUpdate", () => {
  it.effect("retains desired demand and retries unapplied sidecar state", () =>
    Effect.gen(function* () {
      const initial = {
        hostPower: basePower,
        liveSubscriberCount: 0,
        sampleIntervalMs: 5_000,
      };
      const desired = yield* Ref.make(initial);
      const applied = yield* Ref.make(initial);
      const failure = new Error("sidecar write failed");
      const receivedStates: Array<readonly [number, number]> = [];

      const received = yield* commitCollectionControlUpdate(
        desired,
        applied,
        (current) => ({
          ...current,
          liveSubscriberCount: 1,
          sampleIntervalMs: 1_000,
        }),
        (previous, next) => {
          receivedStates.push([previous.sampleIntervalMs, next.sampleIntervalMs]);
          return Effect.fail(failure);
        },
      ).pipe(Effect.flip);

      expect(received).toBe(failure);
      expect(yield* Ref.get(desired)).toEqual({
        ...initial,
        liveSubscriberCount: 1,
        sampleIntervalMs: 1_000,
      });
      expect(yield* Ref.get(applied)).toEqual(initial);

      yield* commitCollectionControlUpdate(
        desired,
        applied,
        (current) => current,
        (previous, next) => {
          receivedStates.push([previous.sampleIntervalMs, next.sampleIntervalMs]);
          return Effect.void;
        },
      );
      expect(receivedStates).toEqual([
        [5_000, 1_000],
        [5_000, 1_000],
      ]);
      expect(yield* Ref.get(applied)).toEqual(yield* Ref.get(desired));
    }),
  );

  it.effect("serializes startup synchronization with runtime control updates", () =>
    Effect.gen(function* () {
      const initial = {
        hostPower: basePower,
        liveSubscriberCount: 0,
        sampleIntervalMs: 5_000,
      };
      const desired = yield* Ref.make(initial);
      const applied = yield* Ref.make(initial);
      const ready = yield* Ref.make(false);
      const mutex = yield* Semaphore.make(1);
      const startupApplying = yield* Deferred.make<void>();
      const releaseStartup = yield* Deferred.make<void>();
      const appliedIntervals: Array<number> = [];

      const startupFiber = yield* synchronizeCollectionControlOnStart(
        mutex,
        desired,
        applied,
        (control) =>
          Effect.sync(() => {
            appliedIntervals.push(control.sampleIntervalMs);
          }).pipe(
            Effect.andThen(Deferred.succeed(startupApplying, undefined)),
            Effect.andThen(Deferred.await(releaseStartup)),
            Effect.asVoid,
          ),
        Ref.set(ready, true),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(startupApplying);

      const updateFiber = yield* mutex
        .withPermits(1)(
          commitCollectionControlUpdate(
            desired,
            applied,
            (current) => ({
              ...current,
              liveSubscriberCount: 1,
              sampleIntervalMs: 1_000,
            }),
            (_previous, next) =>
              Effect.gen(function* () {
                expect(yield* Ref.get(ready)).toBe(true);
                appliedIntervals.push(next.sampleIntervalMs);
              }),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(yield* Ref.get(desired)).toEqual(initial);

      yield* Deferred.succeed(releaseStartup, undefined);
      yield* Fiber.join(startupFiber);
      yield* Fiber.join(updateFiber);

      expect(appliedIntervals).toEqual([5_000, 1_000]);
      expect(yield* Ref.get(applied)).toEqual(yield* Ref.get(desired));
    }),
  );
});

it.effect("bounds a process-table write that outlasts the deadline", () =>
  Effect.gen(function* () {
    const response = yield* Deferred.make<void>();
    const writing = yield* Deferred.make<void>();
    const fiber = yield* requestProcessTable(
      Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.sleep(300))),
      response,
      Duration.millis(250),
    ).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(writing);
    yield* TestClock.adjust(250);
    expect(fiber.pollUnsafe()?._tag).toBe("Success");
    expect((yield* Fiber.join(fiber)).timeoutMs).toBe(250);
  }),
);

const serverTestLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-native-telemetry-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("starts no monitor that still waits for its start when the server stops", () =>
  Effect.gen(function* () {
    const isWaiting = yield* Deferred.make<void>();
    const wait = yield* Deferred.make<void>();
    let hasStarted = false;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.andThen(
        beforeStart(Effect.andThen(Deferred.succeed(isWaiting, undefined), Deferred.await(wait))),
        Effect.suspend(() => {
          hasStarted = true;
          return Effect.die("This monitor does nothing.");
        }),
      ),
    );
    const server = yield* Scope.fork(yield* Effect.scope);
    yield* make().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(ResourceMonitorBinary.ResourceMonitorBinary, {
        resolve: Effect.succeed("resource-monitor"),
      }),
      Scope.provide(server),
    );
    yield* Deferred.await(isWaiting);

    const stopping = yield* Effect.forkChild(Scope.close(server, Exit.void), {
      startImmediately: true,
    });
    yield* Deferred.succeed(wait, undefined);
    yield* Fiber.join(stopping);

    expect(hasStarted).toBe(false);
  }).pipe(Effect.provide(serverTestLayer)),
);

it.live.skipIf(isWindowsHost)("ends a monitor that ignores SIGTERM when the server stops", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pipe = yield* processPipe;
    const monitor = `${yield* fs.makeTempDirectoryScoped()}/resource-monitor`;
    yield* fs.writeFileString(
      monitor,
      `#!/bin/sh\nexec "${process.execPath}" -e "${ignoringSigterm(pipe.path).replaceAll('"', '\\"')}"\n`,
      { mode: 0o755 },
    );
    const server = yield* Scope.fork(yield* Effect.scope);
    yield* make().pipe(
      Effect.provideService(ResourceMonitorBinary.ResourceMonitorBinary, {
        resolve: Effect.succeed(monitor),
      }),
      Scope.provide(server),
    );
    yield* pipe.started;

    // Detached, as a monitor that does not end would hold up the end of this test too.
    yield* Fiber.join(yield* Effect.forkDetach(Scope.close(server, Exit.void)));

    yield* pipe.ended;
  }).pipe(Effect.provide(serverTestLayer)),
);
