// @effect-diagnostics nodeBuiltinImport:off -- reads the files a nested Vitest wrote.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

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
  NodeChildProcess.spawn(process.execPath, ["-e", source, process.env.PIPE_PATH], { stdio: "ignore" });
  return new Promise(() => {});
}, 300_000);
`;

const nested = (files: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      nestedVitest({ packageDir, files: { "package.json": '{"type":"module"}', ...files } }),
    ),
    ({ end }) => Effect.promise(end),
  );

describe("nestedVitest", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.live(
    "a test's limit ends every process of the run, and later tests get the reason",
    ({ signal }) => {
      const limit = new AbortController();
      return Effect.gen(function* () {
        const pipe = yield* processPipe;
        const fixtures = yield* nested({
          "vite.config.mjs": 'console.log("the config was read"); export default {};',
          "waiting.test.mjs": WAITING,
        });
        vi.stubEnv("PIPE_PATH", pipe.path);
        const stopped = expect(fixtures.run(limit.signal)).rejects.toThrow(
          /^The nested Vitest run was stopped: Test timed out in 60000ms\.\nIt had printed:\n[^]*the config was read/,
        );
        yield* pipe.started;
        limit.abort(new Error("Test timed out in 60000ms.\nWhat its processes were doing."));
        yield* Effect.promise(() => stopped);
        yield* pipe.ended;
        yield* Effect.promise(() =>
          expect(fixtures.run(signal)).rejects.toThrow("timed out in 60000ms"),
        );
      });
    },
  );

  it.live("a run's failures stay out of the summary of the job that runs its test", ({ signal }) =>
    Effect.gen(function* () {
      const fixtures = yield* nested({
        "failing.test.mjs":
          'import { it } from "vite-plus/test";\nit("fails", () => { throw new Error("on purpose"); });',
      });
      vi.stubEnv("GITHUB_ACTIONS", "true");
      vi.stubEnv("GITHUB_STEP_SUMMARY", "summary.md");
      const { folder, status, terminal } = yield* Effect.promise(() => fixtures.run(signal));
      expect(status).toBe(1);
      expect(terminal).toContain("Error: on purpose");
      expect(terminal).not.toContain("::error");
      expect(NodeFS.existsSync(NodePath.join(folder, "summary.md"))).toBe(false);
      yield* Effect.promise(fixtures.end);
      expect(NodeFS.existsSync(folder)).toBe(false);
    }),
  );
});
