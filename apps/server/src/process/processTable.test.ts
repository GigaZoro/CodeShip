import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { listProcesses } from "./processTable.ts";

it.effect("tells a process that ended and waits for its parent from one that runs", () =>
  Effect.gen(function* () {
    const stdout = [
      "   41     1    41 Ss   Sat Jan  1 00:00:00 2000",
      "   42    41    41 Z    Sat Jan  1 00:00:01 2000",
      "   43    41    41 S+   Sat Jan  1 00:00:02 2000",
      "",
    ].join("\n");
    const rows = yield* listProcesses({
      run: () =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    });

    assert.deepEqual(
      rows.map(({ pid, zombie }) => [pid, zombie]),
      [
        [41, false],
        [42, true],
        [43, false],
      ],
    );
  }),
);
