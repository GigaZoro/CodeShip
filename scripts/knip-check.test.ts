import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { KnipCheckPassFailedError, runKnipCheck } from "./knip-check.ts";
import {
  KNIP_CHECK_PASSES,
  knipCheckPassArgs,
  repositoryCheckTasks,
  type KnipCheckPass,
} from "./lib/cached-tests.ts";

const decodeRootScripts = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })),
);
const isKnipCheckPassFailedError = Schema.is(KnipCheckPassFailedError);

const mockProcess = (exit: number) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

it.layer(NodeServices.layer)("knip-check structured pass sharing", (it) => {
  it.effect(
    "drives package.json knip:check, vite.config repositoryCheckTasks, and check:changed from one pass list",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
        const manifest = yield* fs
          .readFileString(path.join(repoRoot, "package.json"))
          .pipe(Effect.flatMap(decodeRootScripts));

        assert.strictEqual(manifest.scripts["knip:check"], "node scripts/knip-check.ts");

        const defaultTasks = repositoryCheckTasks(repoRoot);
        for (const pass of KNIP_CHECK_PASSES) {
          assert.strictEqual(defaultTasks[pass.task]?.command, `knip ${pass.args}`);
        }
        assert.deepStrictEqual(knipCheckPassArgs(), [
          ["run", "knip:check:files"],
          ["run", "knip:check:exports"],
        ]);

        const spawned: Array<readonly [string, ReadonlyArray<string>, string | undefined]> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die("expected standard command");
          }
          spawned.push([command.command, command.args.map(String), command.options?.cwd]);
          return Effect.succeed(mockProcess(0));
        });

        yield* runKnipCheck({ cwd: repoRoot }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        assert.deepStrictEqual(spawned, [
          ["vp", ["run", "knip:check:files"], repoRoot],
          ["vp", ["run", "knip:check:exports"], repoRoot],
        ]);

        const customPasses: ReadonlyArray<KnipCheckPass> = [
          ...KNIP_CHECK_PASSES,
          { task: "knip:check:types", args: "--include types --no-config-hints" },
        ];
        const customTasks = repositoryCheckTasks(repoRoot, customPasses);
        assert.deepStrictEqual(
          Object.keys(customTasks).filter((name) => name.startsWith("knip:check:")),
          ["knip:check:files", "knip:check:exports", "knip:check:types"],
        );
        assert.strictEqual(
          customTasks["knip:check:types"]?.command,
          "knip --include types --no-config-hints",
        );
        assert.deepStrictEqual(knipCheckPassArgs(customPasses), [
          ["run", "knip:check:files"],
          ["run", "knip:check:exports"],
          ["run", "knip:check:types"],
        ]);

        spawned.length = 0;
        yield* runKnipCheck({ cwd: repoRoot, passes: customPasses }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        assert.deepStrictEqual(spawned, [
          ["vp", ["run", "knip:check:files"], repoRoot],
          ["vp", ["run", "knip:check:exports"], repoRoot],
          ["vp", ["run", "knip:check:types"], repoRoot],
        ]);
      }),
  );

  it.effect("stops on the first failing knip pass and propagates its exit code", () =>
    Effect.gen(function* () {
      const attempted: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected standard command");
        }
        attempted.push(command.args.map(String));
        return Effect.succeed(mockProcess(attempted.length === 1 ? 3 : 0));
      });

      const exit = yield* Effect.exit(
        runKnipCheck({ cwd: "/repo" }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "linux"),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(attempted, [["run", "knip:check:files"]]);
      if (Exit.isFailure(exit)) {
        const squashed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
        assert.isTrue(isKnipCheckPassFailedError(squashed?.error));
        if (isKnipCheckPassFailedError(squashed?.error)) {
          assert.strictEqual(squashed.error.task, "knip:check:files");
          assert.strictEqual(squashed.error.exitCode, 3);
        }
      }
    }),
  );
});
