// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CHECKOUT_CACHE,
  copyCache,
  recordedGroups,
  replayedChecks,
  wipeRecords,
} from "./cache-records.ts";
import { TEST_FILES_MARKER } from "./cached-tests.ts";
import { createViteCacheDb, readViteCacheDb } from "./vite-task-cache.testkit.ts";

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cache-records-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

/** What a pass of these test files prints, between the bytes Vite+ stores around it. */
const passOf = (...files: Array<string>) =>
  Buffer.concat([
    Buffer.from([0, 255, 1]),
    Buffer.from(
      `Tests passed\n${TEST_FILES_MARKER}${JSON.stringify(Object.fromEntries(files.map((file) => [file, "passed"])))}\n`,
    ),
    Buffer.from([254, 0]),
  ]);
const keys = (file: string) => readViteCacheDb(file).entries.map(({ key }) => key);

describe("recordedGroups", () => {
  it.effect("names the files of each cached pass once, from every cache version", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      createViteCacheDb(cache, "v22", [{ key: "1", value: passOf("z.test.ts") }]);
      createViteCacheDb(cache, "v23", [
        { key: "1", value: passOf("b.test.ts", "a.test.ts") },
        { key: "2", value: passOf("b.test.ts", "a.test.ts") },
        { key: "3", value: Buffer.concat([passOf("c.test.ts"), passOf("d.test.ts")]) },
        { key: "4", value: "a pass that names no test" },
        { key: "5", value: `${TEST_FILES_MARKER}{broken}` },
      ]);
      const { groups, unreadable } = recordedGroups(cache);
      assert.sameDeepMembers(groups, [
        ["z.test.ts"],
        ["b.test.ts", "a.test.ts"],
        ["c.test.ts"],
        ["d.test.ts"],
      ]);
      assert.strictEqual(unreadable, 2);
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
      assert.deepStrictEqual(keys(NodePath.join(copy, "v23", "cache.db")), ["1"]);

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
      const files = ["one.0", "one.1", "two.0"].map((partition) =>
        createViteCacheDb(NodePath.join(directory, "tests", partition), "v23", [
          { task: "alone", key: "alone", value: passOf(wrong) },
          { task: "grouped", key: "grouped", value: passOf("b.test.ts", wrong) },
          { task: "nested", key: "nested", value: passOf(`apps/web/${wrong}`) },
          { task: "other", key: "other", value: passOf("b.test.ts") },
        ]),
      );
      assert.deepStrictEqual(yield* wipeRecords(directory, [], [wrong]), []);
      for (const file of files) {
        assert.deepStrictEqual(readViteCacheDb(file), {
          entries: [
            { rowid: 3, key: "nested" },
            { rowid: 4, key: "other" },
          ],
          fingerprints: [
            { task: "nested", entryKey: "nested" },
            { task: "other", entryKey: "other" },
          ],
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("removes a task's passes from every checkout's cache, with those no task names", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const checkouts = ["main", "worktree", "never installed"].map((name) =>
        NodePath.join(directory, name),
      );
      const files = checkouts.slice(0, 2).map((checkout) =>
        createViteCacheDb(NodePath.join(checkout, CHECKOUT_CACHE), "v23", [
          { task: "\u0001typecheck\u0000packages/a", key: "wrong", value: "pass" },
          { task: "\u0001typecheck\u0000packages/b", key: "package", value: "pass" },
          { task: "\u0001licenses:check\u0000", key: "root", value: "pass" },
          { key: "unnamed", value: "pass" },
        ]),
      );
      assert.deepStrictEqual(
        yield* wipeRecords(directory, checkouts, ["packages/a#typecheck"]),
        [],
      );
      for (const file of files) assert.deepStrictEqual(keys(file), ["package", "root"]);
      yield* wipeRecords(directory, checkouts, ["licenses:check"]);
      for (const file of files) assert.deepStrictEqual(keys(file), ["package"]);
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
