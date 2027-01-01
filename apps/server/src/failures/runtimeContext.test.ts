// @effect-diagnostics nodeBuiltinImport:off -- Git's own trace shows which repository a real lookup opened.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { GIT_CALL_LIMITS, GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-limits.cjs";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { snapshotFailureRuntime } from "./runtimeContext.ts";

const recordedRuntime = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT codeship_sha, agent_config_sha FROM failure_runtime`;
});

const decodeRepository = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ worktree: Schema.String })),
);

const gitTraces = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 runtime context-"));
    const traces = NodePath.join(root, "traces");
    NodeFS.mkdirSync(traces);
    vi.stubEnv("GIT_TRACE2_EVENT", traces);
    const startedIn = process.cwd();
    process.chdir(root);
    return {
      root,
      startedIn,
      read: () =>
        NodeFS.readdirSync(traces)
          .map((file) => NodeFS.readFileSync(NodePath.join(traces, file), "utf8"))
          .join(""),
    };
  }),
  ({ root, startedIn }) =>
    Effect.sync(() => {
      vi.unstubAllEnvs();
      process.chdir(startedIn);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
);

it.effect("a server test that opens a database starts no Git for its build or agent config", () =>
  Effect.gen(function* () {
    const traces = yield* gitTraces;
    const rows = yield* recordedRuntime.pipe(Effect.provide(SqlitePersistence.layerMemory));
    assert.deepEqual(rows, [{ codeship_sha: null, agent_config_sha: "0".repeat(40) }]);
    assert.equal(traces.read(), "");
  }),
);

it.effect.each([
  ["an absolute", (home: string) => home],
  // Windows takes a home of fewer than three characters for none.
  ["a relative", NodePath.basename],
] as const)(
  "records the agent config's commit from %s home and opens no other repository",
  ([, home]) =>
    Effect.gen(function* () {
      const traces = yield* gitTraces;
      const fullHome = NodePath.join(traces.root, "home");
      const agents = NodePath.join(fullHome, ".agents");
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, {
          cwd: agents,
          encoding: "utf8",
          maxBuffer: GIT_OUTPUT_MAX_BYTES,
          ...GIT_CALL_LIMITS,
          env: {
            ...process.env,
            GIT_TRACE2_EVENT: "0",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "t3",
            GIT_AUTHOR_EMAIL: "t3@example.com",
            GIT_COMMITTER_NAME: "t3",
            GIT_COMMITTER_EMAIL: "t3@example.com",
          },
        }).trim();
      NodeFS.mkdirSync(agents, { recursive: true });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "config");
      vi.stubEnv("HOME", home(fullHome));
      vi.stubEnv("USERPROFILE", home(fullHome));

      const rows = yield* Effect.andThen(snapshotFailureRuntime(), recordedRuntime).pipe(
        Effect.provide(
          Layer.merge(
            SqlitePersistence.layerMemory,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          ),
        ),
      );
      assert.deepEqual(rows, [{ codeship_sha: null, agent_config_sha: git("rev-parse", "HEAD") }]);
      const opened = new Set(
        traces
          .read()
          .split("\n")
          .filter((line) => line.includes('"event":"def_repo"'))
          .map((line) => NodeFS.realpathSync.native(decodeRepository(line).worktree)),
      );
      assert.deepEqual([...opened], [NodeFS.realpathSync.native(agents)]);
    }),
);
