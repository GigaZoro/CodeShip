// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CHECKOUT_CACHE,
  copyCache,
  recordedGroups,
  replayedChecks,
  wipeRecords,
} from "./cache-records.ts";
import { EDITED_TEST, TEST_GROUP_RUNNER } from "./cached-tests.ts";
import {
  cachedOutputs,
  commandKey,
  createViteCacheDb,
  readViteCacheDb,
  taskFingerprint,
  testGroupKey,
  tracedTempDir,
} from "./vite-task-cache.testkit.ts";

const tempDirectoryIn = (parent: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(parent, "cache-records-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
const tempDirectory = tempDirectoryIn(NodeOS.tmpdir());

describe("recordedGroups", () => {
  it.effect("names the files each pass ran once and in order, from every cache version", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      const value = "a pass";
      const runner = `lib/${TEST_GROUP_RUNNER}`;
      createViteCacheDb(cache, "v22", [{ key: testGroupKey(["z.test.ts"]), value }]);
      createViteCacheDb(cache, "v23", [
        { key: testGroupKey(["scripts/b.test.ts", "scripts/a.test.ts"], "scripts", "1"), value },
        { key: testGroupKey(["scripts/b.test.ts", "scripts/a.test.ts"], "scripts", "2"), value },
        { key: testGroupKey(["apps/web/src/é.test.tsx"], "apps/web"), value },
        {
          key: commandKey("scripts", "node", [runner, `${EDITED_TEST}./c.test.ts`, "--"]),
          value,
        },
      ]);
      const { groups, unreadable } = recordedGroups(cache);
      assert.sameDeepMembers(groups, [
        ["z.test.ts"],
        ["scripts/b.test.ts", "scripts/a.test.ts"],
        ["apps/web/src/é.test.tsx"],
        ["scripts/c.test.ts"],
      ]);
      assert.strictEqual(unreadable, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("counts each pass whose files it cannot tell", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      const whole = testGroupKey(["a.test.ts"]);
      const runner = `scripts/lib/${TEST_GROUP_RUNNER}`;
      createViteCacheDb(
        cache,
        "v23",
        [
          "a key of another kind",
          whole.subarray(0, 60),
          commandKey("scripts", "node_modules/.bin/tsc", ["--noEmit"]),
          commandKey("", "node", [runner, "./a.test.ts"]),
          commandKey("", "node", [runner, "--"]),
          commandKey("", "node", [runner, "./a.ts", "--"]),
        ].map((key) => ({ key, value: "a pass" })),
      );
      assert.deepStrictEqual(recordedGroups(cache), { groups: [], unreadable: 6 });
    }).pipe(Effect.scoped),
  );

  it.effect("fails on a cache whose tables it does not know", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      NodeFS.mkdirSync(NodePath.join(cache, "v99"));
      {
        using database = new NodeSqlite.DatabaseSync(NodePath.join(cache, "v99", "cache.db"));
        database.exec("CREATE TABLE results (id INTEGER PRIMARY KEY, output BLOB)");
      }
      assert.throws(() => recordedGroups(cache), /keeps its passes in a way this audit does not/);
    }).pipe(Effect.scoped),
  );
});

describe("copyCache", () => {
  it.effect("copies every pass, and fails on a cache it cannot read", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const source = NodePath.join(directory, "source");
      createViteCacheDb(source, "v23", [{ task: "t", key: "1", value: "pass" }]);
      const copy = NodePath.join(directory, "copy");
      yield* copyCache(source, copy);
      assert.deepStrictEqual(cachedOutputs(NodePath.join(copy, "v23", "cache.db")), ["pass"]);

      NodeFS.writeFileSync(NodePath.join(source, "v23", "cache.db"), "not a database".repeat(99));
      const error = yield* copyCache(source, NodePath.join(directory, "none")).pipe(Effect.flip);
      assert.include(error, `${source} could not be copied`);
    }).pipe(Effect.scoped),
  );
});

describe("replayedChecks", () => {
  const plan = (tasks: Record<string, ReadonlyArray<string>>) =>
    JSON.stringify({
      version: 1,
      plan: Object.fromEntries(
        Object.entries(tasks).map(([check, statuses]) => [
          check,
          { name: check, steps: statuses.map((status) => ({ program: "p", cache: { status } })) },
        ]),
      ),
    });

  it.effect("names the tasks whose every step would be replayed", () =>
    Effect.gen(function* () {
      const output = `note: planning\n${plan({
        "packages/a#typecheck": ["hit"],
        "packages/b#typecheck": ["changed"],
        "licenses:check": ["hit", "hit"],
        "knip:check:files": ["hit", "noBaseline"],
        "test-cache": [],
      })}\n`;
      assert.deepStrictEqual(yield* replayedChecks(output), [
        "packages/a#typecheck",
        "licenses:check",
      ]);
    }),
  );

  it.effect.each<[string, string, string]>([
    ["no plan", "error: Task not found", "vp printed no run plan: error: Task not found"],
    ["a plan of another shape", '{"tasks":[]}', "vp's run plan has another shape"],
  ])("fails on %s instead of finding nothing cached", ([, output, reason]) =>
    Effect.gen(function* () {
      assert.include(yield* replayedChecks(output).pipe(Effect.flip), reason);
    }),
  );
});

describe("wipeRecords", () => {
  it.effect("removes a test file's passes from every install's cache, and no other pass", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const wrong = "packages/a/src/wrong.test.ts";
      const other = "packages/a/src/b.test.ts";
      const files = ["one.0", "one.1", "two.0"].map((partition) =>
        createViteCacheDb(NodePath.join(directory, "tests", partition), "v23", [
          { task: "alone", key: testGroupKey([wrong], "packages/a"), value: "alone" },
          { task: "grouped", key: testGroupKey([other, wrong], "packages/a"), value: "grouped" },
          { task: "nested", key: testGroupKey([`apps/web/${wrong}`], "apps/web"), value: "nested" },
          { task: "other", key: testGroupKey([other], "packages/a"), value: "other" },
          { task: "unknown", key: "a key of another kind", value: "unknown" },
        ]),
      );
      assert.deepStrictEqual(yield* wipeRecords(directory, [], [wrong]), []);
      for (const file of files) {
        assert.deepStrictEqual(cachedOutputs(file), ["nested", "other"]);
        assert.deepStrictEqual(
          readViteCacheDb(file).fingerprints.map(({ task }) => task),
          ["nested", "other"],
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "removes a task's passes from every checkout's cache, and none of a like-named one",
    () =>
      Effect.gen(function* () {
        const directory = yield* tempDirectory;
        const checkouts = ["main", "worktree", "never installed"].map((name) =>
          NodePath.join(directory, name),
        );
        const pass = (task: string, packageDirectory: string, env = "") => ({
          task: taskFingerprint(task, packageDirectory),
          key: commandKey(packageDirectory, task, [], env),
          value: `${packageDirectory}#${task}`,
        });
        const { task: _, ...earlier } = pass("typecheck", "packages/acp", "earlier");
        const { task: __, ...earlierOther } = pass("typecheck", "packages/acp-registry", "earlier");
        const files = checkouts
          .slice(0, 2)
          .map((checkout) =>
            createViteCacheDb(NodePath.join(checkout, CHECKOUT_CACHE), "v23", [
              pass("typecheck", "packages/acp"),
              { ...earlier, value: "earlier" },
              pass("typecheck", "packages/acp-registry"),
              { ...earlierOther, value: "earlier registry" },
              pass("build", "packages/acp"),
              pass("licenses:check", ""),
              pass("knip:check", ""),
              { key: "a key of another kind", value: "unknown" },
            ]),
          );
        assert.deepStrictEqual(
          yield* wipeRecords(directory, checkouts, ["packages/acp#typecheck"]),
          [],
        );
        const left = [
          "packages/acp-registry#typecheck",
          "earlier registry",
          "packages/acp#build",
          "#licenses:check",
          "#knip:check",
        ];
        for (const file of files) assert.deepStrictEqual(cachedOutputs(file), left);
        yield* wipeRecords(directory, checkouts, ["licenses:check"]);
        for (const file of files) {
          assert.deepStrictEqual(
            cachedOutputs(file),
            left.filter((value) => value !== "#licenses:check"),
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect("removes only the named tasks from a cache that Vite+ wrote", () =>
    Effect.gen(function* () {
      const checkout = NodeFS.realpathSync(yield* tempDirectoryIn(tracedTempDir()));
      const write = (file: string, content: object | string) => {
        const target = NodePath.join(checkout, file);
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        NodeFS.writeFileSync(
          target,
          typeof content === "string" ? content : JSON.stringify(content),
        );
      };
      const packages = ["acp", "acp-registry"];
      write("pnpm-workspace.yaml", 'packages: ["packages/*"]\n');
      write("package.json", { name: "root", scripts: { "licenses:check": "node check.mjs" } });
      write("check.mjs", "");
      for (const name of packages) {
        write(`packages/${name}/package.json`, { name, scripts: { typecheck: "node check.mjs" } });
        write(`packages/${name}/check.mjs`, "");
      }
      const vp = (...args: Array<string>) =>
        NodeChildProcess.execFileSync(
          process.execPath,
          [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), "run", ...args],
          {
            cwd: checkout,
            encoding: "utf8",
            env: { ...process.env, VP_REMOTE_CACHE: "off", VITE_CACHE_PATH: undefined },
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 120_000,
          },
        );
      const typechecks = [
        "--cache",
        ...packages.flatMap((name) => ["--filter", name]),
        "typecheck",
      ];
      const licenses = ["--cache", "licenses:check"];
      const replayed = Effect.fnUntraced(function* () {
        const plans = [typechecks, licenses].map((args) => vp("--dry-run", "--json", ...args));
        return (yield* Effect.forEach(plans, replayedChecks)).flat();
      });
      vp(...typechecks);
      vp(...licenses);
      assert.sameMembers(yield* replayed(), [
        "packages/acp#typecheck",
        "packages/acp-registry#typecheck",
        "licenses:check",
      ]);

      const wipe = (check: string) =>
        wipeRecords(NodePath.join(checkout, "none"), [checkout], [check]);
      assert.deepStrictEqual(yield* wipe("packages/acp#typecheck"), []);
      assert.sameMembers(yield* replayed(), ["packages/acp-registry#typecheck", "licenses:check"]);
      assert.deepStrictEqual(yield* wipe("licenses:check"), []);
      assert.deepStrictEqual(yield* replayed(), ["packages/acp-registry#typecheck"]);
    }).pipe(Effect.scoped),
  );

  it.effect("removes every pass from every cache", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const checkout = NodePath.join(directory, "main");
      const files = [
        NodePath.join(directory, "tests", "one.0"),
        NodePath.join(directory, "tests", "two.0"),
        NodePath.join(checkout, CHECKOUT_CACHE),
      ].flatMap((cache) =>
        ["v22", "v23"].map((version) =>
          createViteCacheDb(cache, version, [{ task: "t", key: "k", value: "pass" }]),
        ),
      );
      assert.deepStrictEqual(yield* wipeRecords(directory, [checkout], "all"), []);
      for (const file of files) {
        assert.deepStrictEqual(readViteCacheDb(file), { entries: [], fingerprints: [] });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("answers each cache it could not remove a pass from", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const version = NodePath.join(directory, "tests", "one.0", "v23");
      NodeFS.mkdirSync(version, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(version, "cache.db"), "not a database".repeat(99));
      const [failure, ...rest] = yield* wipeRecords(directory, [], ["a.test.ts"]);
      assert.include(failure, version);
      assert.deepStrictEqual(rest, []);
    }).pipe(Effect.scoped),
  );
});
