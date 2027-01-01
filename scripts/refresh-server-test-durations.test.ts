import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { completeRun, mergeDurations, refresh } from "./refresh-server-test-durations.ts";
import {
  readServerDurations,
  serverDurationMs,
  SERVER_DURATIONS_PATH,
  type ServerDurations,
} from "./lib/server-test-durations.ts";

const a = "apps/server/src/a.test.ts";
const b = "apps/server/src/b.test.ts";
const files = new Set([a, b]);
const passed = "Test Files  1 passed (1)";
const skipped = "↓ src/b.test.ts (1 test | 1 skipped)";

it.effect(
  "merges fresh complete runs by median, including subsecond files, without overwriting other platforms or skipped tests",
  () =>
    Effect.gen(function* () {
      const runs = yield* Effect.forEach([11, 9000, 3], (ms) =>
        completeRun(files, [
          `2026-12-16T11:30:51.0381579Z  ✓ src\\a.test.ts (1 test) ${ms}ms\r\n${skipped}\r\n Test Files  1 passed | 1 skipped (2)`,
        ]),
      );
      expect(
        mergeDurations(
          { [a]: { linux: 12, win32: 500 }, [b]: { win32: 77 } },
          files,
          "win32",
          runs,
        ),
      ).toEqual({
        [a]: { linux: 12, win32: 11 },
        [b]: { win32: 77 },
      });
    }),
);

it.effect("refuses failed, partial, duplicated, or unaccounted shards", () =>
  Effect.gen(function* () {
    const entry = "✓ src/a.test.ts (1 test) 2ms";
    const first = `${entry}\n${passed}`;
    const second = `✓ src/b.test.ts (2 tests) 480ms\n${passed}`;
    expect(yield* completeRun(files, [first, second])).toEqual(
      new Map([
        [a, 2],
        [b, 480],
      ]),
    );
    for (const reports of [
      [first, "× src/b.test.ts (1 test | 1 failed) 200ms\n Test Files 1 failed (1)"],
      [first],
      [first, first],
      [first, second.replace("480ms", "")],
      [first, second.replace("1 passed", "2 passed")],
      [first, second.replace("src/b", "src/renamed")],
    ])
      expect((yield* Effect.flip(completeRun(files, reports)))._tag).toBe("ObservationError");
  }),
);

it("estimates missing measurements from the host sample, excluding foreign durations", () => {
  const table = { [a]: { linux: 100, win32: 400 }, [b]: { linux: 150 } };
  expect(serverDurationMs(table, "linux")("new.test.ts")).toBe(125);
  expect(serverDurationMs(table, "win32")(b)).toBe(400);
  expect(serverDurationMs(table, "darwin")(b)).toBe(150);
});

// Before its tests a Windows job checks out and installs. That took 2 to 3 minutes, and a slow
// checkout alone may take 8.
const WINDOWS_JOB_SETUP_MINUTES = 10;

const decodeWindowsSuite = Schema.decodeUnknownEffect(
  fromYaml(
    Schema.Struct({
      jobs: Schema.Struct({ server: Schema.Struct({ "timeout-minutes": Schema.Number }) }),
    }),
  ),
);

// A shard takes whole files, so no number of shards helps a file that one job cannot finish.
const filesOverWindowsJob = (table: ServerDurations, jobMinutes: number) =>
  Object.entries(table).flatMap(([file, { win32 = 0 }]) =>
    win32 > (jobMinutes - WINDOWS_JOB_SETUP_MINUTES) * 60_000 ? [file] : [],
  );

it("reports a server test file that a Windows job has no time for after its setup", () => {
  const table = { [a]: { linux: 9_000_000, win32: 35 * 60_000 }, [b]: { win32: 67 * 60_000 } };
  expect(filesOverWindowsJob(table, 45)).toEqual([b]);
});

it.layer(NodeServices.layer)("Windows server job", (it) => {
  // @test-input ../apps/server/src/testUtils/shardWeights.json
  // @test-input ../.github/workflows/windows-suite-fork.yml
  it.effect("has time for every server test file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.join(import.meta.dirname, "..");
      const suite = yield* decodeWindowsSuite(
        yield* fs.readFileString(path.join(root, ".github/workflows/windows-suite-fork.yml")),
      );
      expect(
        filesOverWindowsJob(readServerDurations(root), suite.jobs.server["timeout-minutes"]),
        "Split these files by what they test",
      ).toEqual([]);
    }),
  );
});

it.layer(NodeServices.layer)("refresh command", (it) => {
  it.effect(
    "defaults to fresh Windows runs and preserves the table on stale data or a late local failure",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const table = path.join(root, SERVER_DURATIONS_PATH);
        yield* fs.makeDirectory(path.dirname(table), { recursive: true });
        const now = yield* DateTime.now;
        let created = DateTime.formatIso(now);
        let localRuns = 0;
        const spawner = ChildProcessSpawner.make((cmd) => {
          if (!ChildProcess.isStandardCommand(cmd)) return Effect.die("Unexpected pipeline");
          const endpoint = String(cmd.args[1]);
          let text: string;
          let code = 0;
          if (cmd.command === "git") text = a + "\0";
          else if (cmd.command !== "gh") {
            text = `✓ src/a.test.ts (1 test) 80ms\n${passed}`;
            if (++localRuns === 3) code = 1;
          } else if (endpoint.includes("workflows/")) {
            const runs = [1, 2, 3].map(
              (id) =>
                `{"id":${id},"head_sha":"${"a".repeat(40)}","created_at":"${created}","run_attempt":1,"conclusion":"success"}`,
            );
            text = `{"workflow_runs":[${runs.join(",")}]}`;
          } else if (endpoint.includes("attempts/")) {
            text = '{"jobs":[{"id":4,"name":"Server 1","conclusion":"success"}]}';
          } else text = `✓ src/a.test.ts (1 test) 12ms\n${passed}`;
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(new TextEncoder().encode(text)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const run = (args: string[]) =>
          Command.runWith(refresh, { version: "0.0.0" })(args).pipe(
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        yield* run([]);
        const written = yield* fs.readFileString(table);
        expect(written).toContain('"win32": 12');
        created = DateTime.formatIso(DateTime.subtract(now, { days: 8 }));
        expect((yield* Effect.flip(run([]))).message).toContain("last week");
        expect((yield* Effect.flip(run(["--local"]))).message).toContain("exited with code 1");
        expect(localRuns).toBe(3);
        expect(yield* fs.readFileString(table)).toBe(written);
      }),
  );
});
