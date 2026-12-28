// @effect-diagnostics nodeBuiltinImport:off -- Supply the gate's JSON on the CLI's actual input stream.
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";
import { cli } from "../binCli.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runLedgerFastPath } from "./ledgerFastPath.ts";

const layerCliTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  TestConsole.layer,
);

const gateReport = Effect.fn("failures.cli.test.gateReport")(function* (attemptId: string) {
  return JSON.stringify({
    attemptId,
    producer: "codeship_gate",
    stage: "landing",
    class: "required_operation_failed",
    code: "exit_1",
    occurredAt: DateTime.formatIso(yield* DateTime.now),
  });
});

const runFullCli = Effect.fn("failures.cli.test.runFullCli")(function* (
  args: ReadonlyArray<string>,
) {
  const before = (yield* TestConsole.logLines).length;
  yield* Command.runWith(cli, { version: "0.0.0" })(args);
  return (yield* TestConsole.logLines).slice(before).map((line) => JSON.parse(String(line)));
});

// cli/config.ts holds resolveServerConfig, which creates and repairs the home.
const FULL_CLI_MODULES = ["binCli.ts", "cli/config.ts"];

/** Runs the real entry point and lists which modules of the full CLI it loaded. */
const runEntryPoint = Effect.fn("failures.cli.test.runEntryPoint")(function* (
  args: ReadonlyArray<string>,
  options: { readonly env?: Record<string, string>; readonly stdin?: string } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const reportModules = `
    import { registerHooks } from 'node:module';
    const files = new Set();
    registerHooks({ resolve(specifier, context, next) {
      const found = next(specifier, context);
      const file = found.url.split('/apps/server/src/')[1];
      if (file) files.add(file);
      return found;
    } });
    process.on('exit', () => {
      process.stderr.write([...files].map((file) => 'MODULE=' + file + '\\n').join(''));
    });
  `;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        `data:text/javascript,${encodeURIComponent(reportModules)}`,
        NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
        ...args,
      ],
      {
        env: { T3CODE_HOME: undefined, VITE_DEV_SERVER_URL: undefined, ...options.env },
        stdin: Stream.encodeText(Stream.make(options.stdin ?? "")),
      },
    ),
  );
  const result = yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
  const modules = new Set(
    Array.from(result.stderr.matchAll(/^MODULE=(.+)$/gm), ([, file]) => file),
  );
  expect(modules).toContain("binMain.ts");
  return { ...result, fullCli: FULL_CLI_MODULES.filter((file) => modules.has(file)) };
}, Effect.scoped);

/** Every path under `root` with what a write, a chmod or a directory entry change would alter. */
const snapshot = Effect.fn("failures.cli.test.snapshot")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = ["", ...(yield* fs.readDirectory(root, { recursive: true }))].toSorted();
  return yield* Effect.forEach(names, (name) =>
    fs.stat(path.join(root, name)).pipe(
      Effect.map((info) => ({
        name,
        type: info.type,
        mode: info.mode,
        size: info.size,
        // Readers record their locks in the shared-memory file.
        modified: name.endsWith("-shm") ? null : Option.map(info.mtime, (time) => time.getTime()),
      })),
    ),
  );
});

/** A snapshot that lets files change their contents, as a report changes the ledger. */
const exceptContents = (entries: Effect.Success<ReturnType<typeof snapshot>>) =>
  entries.map(({ name, type, mode, modified }) =>
    type === "Directory" ? { name, type, mode, modified } : { name, type, mode },
  );

/** A home that holds only its database. */
const makeBareHome = Effect.fn("failures.cli.test.makeBareHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "failure-cli-" });
  const filename = path.join(baseDir, "userdata", "statev2.sqlite");
  yield* Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(filename)));
  return { baseDir, filename };
});

it.live("records a gate from stdin without flags and accepts each read mode independently", () =>
  Effect.gen(function* () {
    const { baseDir } = yield* makeBareHome();
    const run = (...args: string[]) => runFullCli([...args, "--base-dir", baseDir]);
    const input = yield* gateReport("gate:one");
    using stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(NodeStream.Readable.from([Buffer.from(input)]) as typeof process.stdin);
    expect(yield* run("report-failure")).toEqual([]);
    expect(yield* run("report-failure", "--audit")).toMatchObject([
      { drills: { session: true, required: true, schedule: true, stall: true, gate: true } },
    ]);
    expect(yield* run("report-failure", "--summary")).toMatchObject([
      [{ events: 1, signatures: 1, overflow: 0 }],
    ]);
    expect(yield* run("failure-receipts", "--after", "0")).toMatchObject([
      { head: 1, deadLetters: 0, receipts: [{ kind: "gate", seq: 1 }] },
    ]);
    expect(stdin).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(layerCliTest)),
);

it.live("answers ledger commands without the full CLI and leaves the home as it was", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, filename } = yield* makeBareHome();
    const atHome = ["--base-dir", baseDir];

    // Hold the database open, as the app does: SQLite adds its own -wal and -shm files for a lone reader.
    using app = new NodeSqlite.DatabaseSync(filename);
    const countEvents = () => app.prepare("SELECT count(*) AS events FROM failure_events").get();
    expect(countEvents()).toEqual({ events: 0 });
    yield* fs.chmod(path.join(baseDir, "userdata"), 0o755);
    const bare = yield* snapshot(baseDir);

    const reported = yield* runEntryPoint(["report-failure", ...atHome], {
      stdin: yield* gateReport("gate:one"),
    });
    expect(reported).toMatchObject({ exitCode: 0, stdout: "", fullCli: [] });
    expect(countEvents()).toEqual({ events: 1 });
    const before = yield* snapshot(baseDir);
    expect(exceptContents(before)).toEqual(exceptContents(bare));

    const reads = [
      ["failure-receipts"],
      ["failure-receipts", "--after", "1"],
      ["report-failure", "--audit"],
      ["report-failure", "--summary"],
    ];
    const expected = yield* Effect.forEach(reads, (args) => runFullCli([...args, ...atHome]));
    expect(yield* snapshot(baseDir)).toEqual(before);
    expect(expected[0]).toMatchObject([{ head: 1, receipts: [{ kind: "gate", seq: 1 }] }]);

    const fast = yield* Effect.forEach(reads, (args) => runEntryPoint([...args, ...atHome]), {
      concurrency: 2,
    });
    for (const result of fast) expect(result).toMatchObject({ exitCode: 0, fullCli: [] });
    expect(fast.map((result) => [JSON.parse(result.stdout)])).toEqual(expected);
    expect(yield* snapshot(baseDir)).toEqual(before);
  }).pipe(Effect.scoped, Effect.provide(layerCliTest)),
);

it.live("reports a missing ledger without creating a home, and leaves help to the full CLI", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "failure-cli-empty-" });
    const env = { T3CODE_HOME: path.join(root, "home") };

    const stdin = yield* gateReport("gate:one");
    const [help, receipts, ...reports] = yield* Effect.all(
      [
        runEntryPoint(["failure-receipts", "--help"], { env }),
        runEntryPoint(["failure-receipts"], { env }),
        runEntryPoint(["report-failure"], { env, stdin }),
        runEntryPoint(["report-failure", "--audit"], { env }),
        runEntryPoint(["report-failure", "--summary"], { env }),
      ],
      { concurrency: 2 },
    );
    for (const result of [receipts, ...reports]) {
      expect(result).toMatchObject({ exitCode: 1, fullCli: [] });
    }
    expect(receipts.stdout + receipts.stderr).toContain(
      "Could not read the local failure ledger. Check the cursor and database version.",
    );
    expect(help).toMatchObject({ exitCode: 0, fullCli: FULL_CLI_MODULES });
    expect(help.stdout).toContain("t3 failure-receipts [flags]");
    expect(yield* fs.readDirectory(root)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(layerCliTest)),
);

it.each([
  ["a missing value", ["--after"]],
  ["a value that is not a number", ["--after", "x"]],
  ["a negative number", ["--after=-1"]],
  ["a number too large to compare", ["--after", "9007199254740993"]],
  ["a repeated flag", ["--after", "1", "--after", "2"]],
  ["another command's flag", ["--audit"]],
  ["a flag every command takes", ["--log-level", "debug"]],
  ["an argument", ["1"]],
  ["an address that is not a URL", ["--dev-url", "x"]],
])("leaves %s to the full CLI", (_, args) => {
  expect(runLedgerFastPath("failure-receipts", args)).toBe(false);
});
