#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { vitePlusCommand } from "./check-changed-command.ts";
import { KNIP_CHECK_PASSES, knipCheckPassArgs, type KnipCheckPass } from "./lib/cached-tests.ts";

export class KnipCheckPassFailedError extends Schema.TaggedError<KnipCheckPassFailedError>()(
  "KnipCheckPassFailedError",
  {
    task: Schema.String,
    exitCode: Schema.Int,
  },
) {
  override get [Runtime.errorExitCode](): number {
    return this.exitCode;
  }

  override get message(): string {
    return `vp run ${this.task} exited with code ${this.exitCode}.`;
  }
}

export const runKnipCheck = Effect.fn("knipCheck.run")(function* (
  options: {
    readonly cwd?: string;
    readonly passes?: ReadonlyArray<Pick<KnipCheckPass, "task">>;
  } = {},
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const root = options.cwd ?? (yield* path.fromFileUrl(new URL("..", import.meta.url)));

  for (const args of knipCheckPassArgs(options.passes ?? KNIP_CHECK_PASSES)) {
    const [program, commandArgs] = vitePlusCommand(args, platform);
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* endingWindowsTrees(spawner, platform, "always").spawn(
          ChildProcess.make(program, commandArgs, {
            cwd: root,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
            forceKillAfter: "5 seconds",
          }),
        );
        return Number(yield* child.exitCode);
      }),
    );
    if (exitCode !== 0) {
      return yield* new KnipCheckPassFailedError({
        task: args[1] ?? args.join(" "),
        exitCode,
      });
    }
  }
});

export const knipCheckCommand = Command.make("knip-check", {}, () => runKnipCheck()).pipe(
  Command.withDescription("Run the repository's cached knip passes in sequence."),
);

if (import.meta.main) {
  Command.run(knipCheckCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
