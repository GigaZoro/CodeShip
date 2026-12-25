// @effect-diagnostics nodeBuiltinImport:off -- looks for the files a nested Vitest wrote.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";
import { afterAll, afterEach, expect, vi } from "vite-plus/test";

import { isWindowsHost } from "./hostPlatform.ts";
import { processPipe } from "./leftoverChild.ts";
import { nestedVitest } from "./nestedVitest.ts";

const packageDir = NodePath.join(import.meta.dirname, "../..");

/** A test that never ends, waiting for a child that holds a `processPipe`. */
const WAITING = `
import * as NodeChildProcess from "node:child_process";
import { it } from "vite-plus/test";
it("waits", () => {
  const source =
    "const s = require('node:net').connect(process.argv[1], () => s.write(String(process.pid)));" +
    " s.on('error', () => {}); s.on('close', () => process.exit()); setTimeout(() => {}, 300_000);";
  NodeChildProcess.spawn(process.execPath, ["-e", source, process.env.PIPE_PATH], {
    stdio: "ignore",
    windowsHide: true,
  });
  return new Promise(() => {});
}, 300_000);
`;

const FAILING = `
import { it } from "vite-plus/test";
it("fails", () => {
  throw new Error("on purpose");
});
`;

const waiting = nestedVitest({
  packageDir,
  files: {
    "package.json": '{"type":"module"}',
    "vite.config.mjs": 'console.log("the config was read"); export default {};',
    "waiting.test.mjs": WAITING,
  },
});
const failing = nestedVitest({
  packageDir,
  files: { "package.json": '{"type":"module"}', "failing.test.mjs": FAILING },
});

/** Completes once nothing is at `path`. */
const deleted = (path: string) =>
  Effect.callback<void>((resume) => {
    const watch = ({ nlink }: NodeFS.Stats) => {
      if (nlink > 0) return;
      NodeFS.unwatchFile(path, watch);
      resume(Effect.void);
    };
    NodeFS.watchFile(path, { interval: 50 }, watch);
    return Effect.sync(() => NodeFS.unwatchFile(path, watch));
  });

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await Promise.all([waiting.end(), failing.end()]);
});

it.live(
  "a test's limit ends every process of the run, and later tests get the reason",
  ({ signal }) => {
    const limit = new AbortController();
    return Effect.gen(function* () {
      const pipe = yield* processPipe;
      vi.stubEnv("PIPE_PATH", pipe.path);
      const run = waiting.run(limit.signal);
      const endedEarly = Effect.promise(() => run).pipe(
        Effect.flatMap(({ terminal }) =>
          Effect.die(new Error(`The run ended before its child started. It printed:\n${terminal}`)),
        ),
      );
      yield* Effect.raceFirst(pipe.started, endedEarly);
      limit.abort(new Error("Test timed out in 60000ms.\nWhat its processes were doing."));
      yield* Effect.promise(() =>
        expect(run).rejects.toThrow(
          /^The nested Vitest run was stopped: Test timed out in 60000ms\.\nIt had printed:\n[^]*the config was read/,
        ),
      );
      yield* pipe.ended;
      yield* Effect.promise(() =>
        expect(waiting.run(signal)).rejects.toThrow("timed out in 60000ms"),
      );
    });
  },
);

// On Windows the job that holds the nested run closes with the process that started it.
it.live.skipIf(isWindowsHost)(
  "an interrupt of the run around it ends a nested run and deletes its folder",
  () =>
    Effect.gen(function* () {
      const folder = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-outer-vitest-"))),
        (made) => Effect.sync(() => NodeFS.rmSync(made, { recursive: true, force: true })),
      );
      const nested = { packageDir, files: { "package.json": "{}", "waiting.test.mjs": WAITING } };
      NodeFS.writeFileSync(NodePath.join(folder, "package.json"), "{}");
      NodeFS.writeFileSync(
        NodePath.join(folder, "outer.test.mjs"),
        `import { nestedVitest } from ${JSON.stringify(NodePath.join(import.meta.dirname, "nestedVitest.ts"))};
        const nested = nestedVitest(${JSON.stringify(nested)});
        afterAll(nested.end);
        it("waits for its nested run", ({ signal }) => nested.run(signal));`,
      );
      const temporary = NodePath.join(folder, "temporary");
      NodeFS.mkdirSync(temporary);
      const pipe = yield* processPipe;
      const outer = yield* ChildProcess.make(
        process.execPath,
        [NodePath.join(packageDir, "node_modules/vite-plus/bin/vp"), "test", "run", "--globals"],
        {
          cwd: folder,
          env: { PIPE_PATH: pipe.path, TMPDIR: temporary },
          extendEnv: true,
          stdin: "ignore",
        },
      );
      const output = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(outer.all)));
      const endedEarly = Effect.flatMap(Fiber.join(output), (printed) =>
        Effect.die(new Error(`The run ended before its child started. It printed:\n${printed}`)),
      );
      yield* Effect.raceFirst(pipe.started, endedEarly);
      const made = NodeFS.readdirSync(temporary).filter((name) => name.includes("nested"));
      expect(made).toHaveLength(1);
      // Like Ctrl+C, which reaches the outer run's process group.
      yield* outer.kill({ killSignal: "SIGINT" });
      yield* pipe.ended;
      yield* deleted(NodePath.join(temporary, made.join()));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("a run's failures stay out of the job that runs its test, and its folder is deleted", async ({
  signal,
}) => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_STEP_SUMMARY", "summary.md");
  const { folder, status, terminal } = await failing.run(signal);
  expect(status).toBe(1);
  expect(terminal).toContain("Error: on purpose");
  expect(terminal).not.toContain("::error");
  expect(NodeFS.existsSync(NodePath.join(folder, "summary.md"))).toBe(false);
  await failing.end();
  expect(NodeFS.existsSync(folder)).toBe(false);
});
