import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeGuestSandbox } from "./ClaudeGuestSandbox.ts";

it.effect("waits for a slow answer about the sandbox's version", () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    const version = yield* Deferred.make<string>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.as(
        Deferred.succeed(asked, undefined),
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(900_000_001),
          exitCode: Effect.as(Deferred.await(version), ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.map(Deferred.isDone(version), (done) => !done),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.fromEffect(Deferred.await(version))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    const making = yield* makeClaudeGuestSandbox().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.forkScoped({ startImmediately: true }),
    );

    yield* Deferred.await(asked);
    yield* TestClock.adjust("1 minute");
    yield* Deferred.succeed(version, "codex-cli 0.172.0\n");

    const sandbox = yield* Fiber.join(making);
    expect(sandbox.wrap({ command: "claude", args: [], env: {} }).command).toBe("/opt/codex");
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, () => "/opt/codex"),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provide(NodeServices.layer),
  ),
);
