// @effect-diagnostics nodeBuiltinImport:off -- Resolves the real CLI entrypoint for a subprocess test.
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const SESSION = {
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
  CLAUDE_CODE_SESSION_ID: "host-session",
  CLAUDE_CODE_SSE_PORT: "51234",
  AI_AGENT: "claude-code_2-1-346_agent",
};

it.live("drops the launching Claude session's variables before the CLI runs anything", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-session-env-test-" });
    const names = [...Object.keys(SESSION), "CLAUDE_CONFIG_DIR"];
    // What the CLI process itself still holds once it is done, which is what it gave its children.
    const report = `
      const names = ${JSON.stringify(names)};
      process.on('exit', () => {
        console.error('KEPT=' + JSON.stringify(names.filter((name) => name in process.env)));
      });
    `;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import",
          `data:text/javascript,${encodeURIComponent(report)}`,
          NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)),
          "--version",
        ],
        {
          env: {
            XDG_CACHE_HOME: `${root}/cache`,
            T3CODE_HOME: `${root}/home`,
            CLAUDE_CONFIG_DIR: `${root}/claude`,
            ...SESSION,
          },
        },
      ),
    );
    const { stdout, stderr, exitCode } = yield* Effect.all(
      {
        stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        exitCode: child.exitCode.pipe(Effect.map(Number)),
      },
      { concurrency: "unbounded" },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/\d+\.\d+\.\d+/);
    expect(stderr).toContain(`KEPT=${JSON.stringify(["CLAUDE_CONFIG_DIR"])}`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
