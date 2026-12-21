#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { localVitePlusCommand } from "./check-changed-command.ts";
import { TEST_FILE } from "./lib/cached-tests.ts";
import {
  medianMs,
  readServerDurations,
  SERVER_DURATIONS_PATH,
  type ServerDurations,
} from "./lib/server-test-durations.ts";

const SAMPLE_COUNT = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const actions = "repos/GigaZoro/CodeShip/actions";
const encodeDurations = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const runsFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      workflow_runs: Schema.Array(
        Schema.Struct({
          id: Schema.Int,
          head_sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
          created_at: Schema.String,
          run_attempt: Schema.Int,
          conclusion: Schema.String,
        }),
      ),
    }),
  ),
);
const jobsFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jobs: Schema.Array(
        Schema.Struct({ id: Schema.Int, name: Schema.String, conclusion: Schema.String }),
      ),
    }),
  ),
);

class ObservationError extends Schema.TaggedError<ObservationError>()("ObservationError", {
  message: Schema.String,
}) {}

export const completeRun = Effect.fn("ServerDurations.completeRun")(function* (
  files: ReadonlySet<string>,
  reports: readonly string[],
) {
  const seen = new Set<string>();
  const times = new Map<string, number>();
  for (const report of reports) {
    let passed = 0;
    let skipped = 0;
    let summary = false;
    for (const raw of report.split(/\r?\n/)) {
      const line = raw
        .replace(/\u001b\[[0-9;]*m/g, "")
        .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "")
        .trim();
      const counts = /^Test Files\s+(\d+) passed(?: \| (\d+) skipped)? \((\d+)\)$/.exec(line);
      if (counts) {
        if (
          summary ||
          Number(counts[1]) !== passed ||
          Number(counts[2] ?? 0) !== skipped ||
          Number(counts[3]) !== passed + skipped
        )
          return yield* new ObservationError({ message: "Incomplete server test report" });
        summary = true;
        continue;
      }
      const result = /^([✓↓]) (.+?) \(\d+ tests?[^)]*\)(?: (\d+)ms)?$/.exec(line);
      if (!result) continue;
      const file = "apps/server/" + result[2]!.replaceAll("\\", "/");
      if (summary || !files.has(file) || seen.has(file))
        return yield* new ObservationError({
          message: "Unexpected or duplicate server test result",
        });
      seen.add(file);
      if (result[1] === "↓") {
        skipped++;
        continue;
      }
      const ms = Number(result[3]);
      if (!Number.isSafeInteger(ms))
        return yield* new ObservationError({ message: `Missing duration for ${file}` });
      times.set(file, Math.max(1, ms));
      passed++;
    }
    if (!summary || !passed)
      return yield* new ObservationError({ message: "Missing passing server test summary" });
  }
  if (!times.size || seen.size !== files.size)
    return yield* new ObservationError({
      message: `Observed ${seen.size} of ${files.size} server files`,
    });
  return times;
});

export function mergeDurations(
  rows: ServerDurations,
  current: ReadonlySet<string>,
  platform: NodeJS.Platform,
  runs: readonly ReadonlyMap<string, number>[],
) {
  const merged: ServerDurations = {};
  for (const file of [...current].sort()) {
    const samples = runs.flatMap((run) => run.get(file) ?? []);
    const row = { ...rows[file] };
    if (samples.length) row[platform] = medianMs(samples);
    if (Object.keys(row).length) merged[file] = row;
  }
  return merged;
}

// Read only stdout. A dying runner can print a complete-looking summary before it exits nonzero.
const output = Effect.fn("ServerDurations.output")(function* (
  exe: string,
  args: string[],
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(exe, args, { cwd, stderr: "inherit", forceKillAfter: "1 second" }),
  );
  const [code, text] = yield* Effect.all(
    [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))],
    { concurrency: 2 },
  );
  if (code !== 0)
    return yield* new ObservationError({ message: `${exe} exited with code ${code}` });
  return text;
}, Effect.scoped);

const testFiles = Effect.fn("ServerDurations.testFiles")(function* (root: string, sha: string) {
  const paths = yield* output(
    "git",
    ["ls-tree", "-r", "-z", "--name-only", sha, "--", "apps/server"],
    root,
  ).pipe(Effect.timeout("30 seconds"));
  // The upgrade chaos suite has its own job in apps/server/vite.config.ts.
  return new Set(
    paths
      .split("\0")
      .filter(
        (file) =>
          TEST_FILE.test(file) &&
          file !== "apps/server/integration/upgradeChaos.integration.test.ts",
      ),
  );
});

const windowsRuns = Effect.fn("ServerDurations.windowsRuns")(function* (root: string) {
  const api = (path: string) =>
    output("gh", ["api", `${actions}/${path}`, "--allow-escape-sequences"], root).pipe(
      Effect.timeout("1 minute"),
    );
  const now = yield* Clock.currentTimeMillis;
  const { workflow_runs } = yield* runsFromJson(
    yield* api(
      "workflows/windows-suite-fork.yml/runs?branch=main&event=push&status=success&per_page=30",
    ),
  );
  const recent = workflow_runs
    .filter((run) => {
      const age = now - Date.parse(run.created_at);
      return run.run_attempt === 1 && run.conclusion === "success" && age >= 0 && age <= WEEK_MS;
    })
    .slice(0, SAMPLE_COUNT);
  if (new Set(recent.map((run) => run.id)).size !== SAMPLE_COUNT)
    return yield* new ObservationError({
      message: "Need three distinct passing Windows suites from the last week",
    });
  return yield* Effect.forEach(recent, function (run) {
    return Effect.gen(function* () {
      const { jobs } = yield* jobsFromJson(
        yield* api(`runs/${run.id}/attempts/1/jobs?per_page=100`),
      );
      const server = jobs.filter((job) => /^Server \d+$/.test(job.name));
      if (!server.length || server.some((job) => job.conclusion !== "success"))
        return yield* new ObservationError({ message: `Incomplete server jobs in run ${run.id}` });
      const files = yield* testFiles(root, run.head_sha);
      const logs = yield* Effect.forEach(server, (job) => api(`jobs/${job.id}/logs`), {
        concurrency: 3,
      });
      yield* Console.log(`Checking Windows run ${run.id} against ${files.size} server files`);
      return yield* completeRun(files, logs);
    });
  });
});

export const refresh = Command.make(
  "refresh-server-test-durations",
  {
    local: Flag.Boolean("local").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Measure three fresh server runs on this host instead of reading the hosted Windows suite.",
      ),
    ),
  },
  ({ local }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* HostProcess.WorkingDirectory;
      const current = yield* testFiles(root, "HEAD");
      const platform = local ? yield* HostProcess.Platform : "win32";
      const runs = local
        ? yield* Effect.forEach(Array.from({ length: SAMPLE_COUNT }), () => {
            const [exe, args] = localVitePlusCommand([
              "test",
              "run",
              "--reporter=default",
              "--no-color",
            ]);
            return output(exe, args, path.join(root, "apps/server")).pipe(
              Effect.timeout("3 hours"),
              Effect.flatMap((log) => completeRun(current, [log])),
            );
          })
        : yield* windowsRuns(root);
      const rows = yield* Effect.try({
        try: () => readServerDurations(root),
        catch: (cause) => new ObservationError({ message: String(cause) }),
      });
      const merged = mergeDurations(rows, current, platform, runs);
      const file = path.join(root, SERVER_DURATIONS_PATH);
      const tmp = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(file),
        prefix: ".durations-",
      });
      const next = path.join(tmp, "table.json");
      yield* fs.writeFileString(next, (yield* encodeDurations(merged)) + "\n");
      yield* fs.rename(next, file);
      yield* Console.log(
        `Updated ${platform} from ${runs.length} complete runs (${runs.map((run) => run.size).join(", ")} timings).`,
      );
    }).pipe(Effect.scoped),
);

if (import.meta.main) {
  Command.run(refresh, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
