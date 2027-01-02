import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { leaderLeavingChild } from "@t3tools/shared/testing/leftoverChild";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { startMetro } from "./session.ts";

const SESSION = new URL("./session.ts", import.meta.url).href;
const { PATH } = process.env;

/** What `startMetro` needs to start a stand-in for Metro that leaves a child and never gets ready. */
const metroStandIn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(checkout, "apps/mobile"), { recursive: true });
  const leftover = yield* leaderLeavingChild();
  yield* fs.writeFileString(
    path.join(checkout, "npx"),
    `#!${process.execPath}\n${leftover.source} setInterval(() => {}, 60_000);`,
    { mode: 0o755 },
  );
  const input = {
    host: "127.0.0.1",
    out: checkout,
    checkout,
    env: { PATH: `${checkout}:${PATH}` },
  };
  return { leftover, input };
});

// The mobile behavior runs start Metro on macOS and Linux only.
it.live.skipIf(isWindowsHost)("ends Metro with what it started when its run stops", () =>
  Effect.gen(function* () {
    const { leftover, input } = yield* metroStandIn;
    const run = yield* startMetro(input).pipe(Effect.scoped, Effect.forkChild);
    yield* leftover.started;

    yield* Fiber.interrupt(run);

    yield* leftover.ended;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The mobile behavior runs start Metro on macOS and Linux only.
it.live.skipIf(isWindowsHost)("ends Metro with what it started when its owner is killed", () =>
  Effect.gen(function* () {
    const { leftover, input } = yield* metroStandIn;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const owner = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import * as Effect from "effect/Effect";
          import { startMetro } from ${JSON.stringify(SESSION)};
          await Effect.runPromise(startMetro(JSON.parse(process.env.METRO)).pipe(Effect.scoped));`,
        ],
        {
          cwd: import.meta.dirname,
          env: { METRO: JSON.stringify(input) },
          extendEnv: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "inherit",
        },
      ),
    );
    yield* leftover.started;

    yield* owner.kill({ killSignal: "SIGKILL" });

    yield* leftover.ended;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
