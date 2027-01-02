import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Windows ends a process without telling it.
it.live.skipIf(isWindowsHost)("removes its fixture when it is told to stop", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const temp = yield* fs.makeTempDirectoryScoped();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const proof = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["prove-family-release.ts"], {
        cwd: import.meta.dirname,
        env: { TMPDIR: temp },
        extendEnv: true,
        stdin: "ignore",
        stderr: "inherit",
      }),
    );

    const printed = yield* proof.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.tap((line) => (line.includes("Disposable fixture") ? proof.kill() : Effect.void)),
      Stream.runCollect,
    );

    expect(printed.at(-1)).toContain("failed while starting the disposable server");
    expect(yield* fs.readDirectory(temp)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
