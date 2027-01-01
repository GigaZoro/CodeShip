#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { localVitePlusCommand } from "./check-changed-command.ts";

type SuiteCommand = readonly [folder: string, program: "vp" | "node", ...args: Array<string>];

export class SuiteFailedError extends Schema.TaggedError<SuiteFailedError>()("SuiteFailedError", {
  commands: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Failed: ${this.commands.join(", ")}`;
  }
}

// Too slow to share a job with the other packages.
const OWN_JOBS = new Set(["apps/server", "apps/web", "scripts"]);

/**
 * What each job of the matrix in windows-suite-fork.yml runs. A new package joins the first one.
 * One command for each package: `vp run` over all of them stops the others once one fails.
 */
export const SUITE_PARTS = new Map<string, ReadonlyArray<SuiteCommand>>([
  [
    "Other packages",
    readWorkspace()
      .filter(({ dir, hasTest }) => hasTest && !OWN_JOBS.has(dir))
      .map(({ dir }) => [dir, "vp", "run", "test"]),
  ],
  [
    "Scripts",
    [
      ["scripts", "vp", "run", "test"],
      ["scripts", "vp", "run", "prove:family-release"],
    ],
  ],
  [
    "Workflow scripts",
    [
      [".", "vp", "test", "run", "--project", "root", "integration/"],
      // Vitest cannot run node:test files.
      [".", "node", "--test", ".github/scripts/*.test.cjs"],
    ],
  ],
]);

/** Runs every command, also after one that failed, so that one run shows every failure. */
export const runCommands = Effect.fn("runCommands")(function* (
  commands: ReadonlyArray<SuiteCommand>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const node = yield* HostProcess.ExecutablePath;
  const failed: Array<string> = [];
  for (const [folder, program, ...args] of commands) {
    const [file, argv] = program === "vp" ? localVitePlusCommand(args) : [node, args];
    const passed = yield* spawner
      .exitCode(
        ChildProcess.make(file, argv, {
          cwd: path.join(root, folder),
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      )
      .pipe(
        Effect.map((exitCode) => exitCode === 0),
        Effect.tapError(Effect.logError),
        Effect.orElseSucceed(() => false),
      );
    if (!passed) failed.push(`${[program, ...args].join(" ")} (in ${folder})`);
  }
  if (failed.length > 0) return yield* new SuiteFailedError({ commands: failed });
});

const windowsSuite = Command.make(
  "windows-suite",
  {
    commands: Argument.ChoiceWithValue("part", [...SUITE_PARTS]).pipe(
      Argument.withDescription("The job of the Windows suite whose tests to run."),
    ),
  },
  ({ commands }) => runCommands(commands),
);

if (import.meta.main) {
  Command.run(windowsSuite, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
