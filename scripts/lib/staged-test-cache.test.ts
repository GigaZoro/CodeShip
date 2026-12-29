// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  PARTITION_BYTES_LIMIT,
  rolloverKeptBytes,
  stageTestCache,
  testCachePartition,
} from "./staged-test-cache.ts";

const withTempDir = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "staged-test-cache-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

const createViteCacheDb = (
  partition: string,
  version: string,
  entries: ReadonlyArray<{
    readonly task?: string;
    readonly key: string;
    readonly value: Buffer | string;
  }>,
) => {
  const dir = NodePath.join(partition, version);
  NodeFS.mkdirSync(dir, { recursive: true });
  const file = NodePath.join(dir, "cache.db");
  using db = new NodeSqlite.DatabaseSync(file);
  db.exec(
    "CREATE TABLE IF NOT EXISTS cache_entries (key BLOB PRIMARY KEY, value BLOB);" +
      "CREATE TABLE IF NOT EXISTS task_fingerprints (key BLOB PRIMARY KEY, value BLOB);",
  );
  const insertEntry = db.prepare("INSERT OR REPLACE INTO cache_entries (key, value) VALUES (?, ?)");
  const insertFingerprint = db.prepare(
    "INSERT OR REPLACE INTO task_fingerprints (key, value) VALUES (?, ?)",
  );
  for (const entry of entries) {
    const key = Buffer.from(entry.key);
    const value = typeof entry.value === "string" ? Buffer.from(entry.value) : entry.value;
    insertEntry.run(key, value);
    if (entry.task !== undefined) {
      insertFingerprint.run(Buffer.from(entry.task), key);
    }
  }
  return file;
};

const readViteCacheDb = (file: string) => {
  using db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  const entries = db
    .prepare("SELECT rowid, CAST(key AS TEXT) AS key FROM cache_entries ORDER BY rowid ASC")
    .all()
    .map((row) => ({ rowid: Number(row.rowid), key: String(row.key) }));
  const fingerprints = db
    .prepare(
      "SELECT CAST(key AS TEXT) AS task, CAST(value AS TEXT) AS entryKey FROM task_fingerprints ORDER BY rowid ASC",
    )
    .all()
    .map((row) => ({ task: String(row.task), entryKey: String(row.entryKey) }));
  return { entries, fingerprints };
};

describe("staged-test-cache", () => {
  it.effect("keeps what one full-repo run wrote, now and after the next rollover", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* withTempDir, "tests");
      const oldPartition = NodePath.join(partitions, "install.0");
      const file = createViteCacheDb(oldPartition, "v23", [
        { task: "task-1", key: "entry-1", value: Buffer.alloc(64 * 1024, 0x41) },
      ]);
      // The largest partition one full run has filled: 868 groups, each entry listing its inputs.
      const fullRunBytes = 2050 * 1024 * 1024;
      NodeFS.truncateSync(file, fullRunBytes);
      assert.isAtLeast(rolloverKeptBytes(PARTITION_BYTES_LIMIT), fullRunBytes);

      const selected = yield* testCachePartition(partitions, "install");
      assert.strictEqual(selected, oldPartition);
      assert.isFalse(NodeFS.existsSync(NodePath.join(partitions, "install.1")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "compacts active task entries into the next generation on rollover while preserving referential integrity",
    () =>
      Effect.gen(function* () {
        const partitions = NodePath.join(yield* withTempDir, "tests");
        const now = Date.UTC(2026, 10, 29, 0, 0, 0);
        yield* TestClock.setTime(now);
        const oldPartition = NodePath.join(partitions, "install.0");

        // Create 4 unreferenced stale entries (older and newer) plus 4 active task-referenced
        // entries. Each payload is ~20 KiB so the source DB is ~180 KiB.
        const payload = (label: string) => Buffer.alloc(20 * 1024, label.charCodeAt(0));
        const sourceFile = createViteCacheDb(oldPartition, "v23", [
          { key: "stale-oldest", value: payload("1") },
          { task: "task-a", key: "active-a", value: payload("a") },
          { key: "stale-mid", value: payload("2") },
          { task: "task-b", key: "active-b", value: payload("b") },
          { task: "task-c", key: "active-c", value: payload("c") },
          { key: "stale-recent-1", value: payload("3") },
          { task: "task-d", key: "active-d", value: payload("d") },
          { key: "stale-newest", value: payload("4") },
        ]);
        const sourceBytes = NodeFS.statSync(sourceFile).size;
        assert.isAbove(sourceBytes, 150 * 1024);

        // What a rollover keeps (~135 KiB) fits all 4 active entries (~80 KiB) and 2 stale ones.
        const limit = sourceBytes;
        const next = yield* testCachePartition(partitions, "install", limit);
        assert.strictEqual(next, NodePath.join(partitions, "install.1"));
        assert.strictEqual(NodeFS.statSync(next!).mtimeMs, now);

        const nextFile = NodePath.join(next!, "v23", "cache.db");
        assert.isTrue(NodeFS.existsSync(nextFile));
        const nextBytes = NodeFS.statSync(nextFile).size;
        assert.isBelow(nextBytes, limit);

        // No leftover temp files in the compacted version directory.
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(next!, "v23")), ["cache.db"]);

        const { entries, fingerprints } = readViteCacheDb(nextFile);
        const keptKeys = entries.map((entry) => entry.key);
        // Active entries go before stale ones: active-a stays, and the newer stale-mid does not.
        assert.deepStrictEqual(keptKeys, [
          "active-a",
          "active-b",
          "active-c",
          "stale-recent-1",
          "active-d",
          "stale-newest",
        ]);
        // Relative recency order (rowid ASC) is preserved across rollover.
        assert.deepStrictEqual(
          fingerprints.map((fp) => [fp.task, fp.entryKey]),
          [
            ["task-a", "active-a"],
            ["task-b", "active-b"],
            ["task-c", "active-c"],
            ["task-d", "active-d"],
          ],
        );

        // The next call with the same limit must reuse install.1 rather than rolling over again.
        const reused = yield* testCachePartition(partitions, "install", limit);
        assert.strictEqual(reused, next);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops task_fingerprints for evicted active entries when even active entries exceed target budget",
    () =>
      Effect.gen(function* () {
        const partitions = NodePath.join(yield* withTempDir, "tests");
        const oldPartition = NodePath.join(partitions, "install.0");
        const payload = (label: string) => Buffer.alloc(32 * 1024, label.charCodeAt(0));
        const sourceFile = createViteCacheDb(oldPartition, "v23", [
          { task: "task-1", key: "entry-1", value: payload("1") },
          { task: "task-2", key: "entry-2", value: payload("2") },
          { task: "task-3", key: "entry-3", value: payload("3") },
          { task: "task-4", key: "entry-4", value: payload("4") },
        ]);
        const limit = NodeFS.statSync(sourceFile).size;

        const next = yield* testCachePartition(partitions, "install", limit);
        assert.strictEqual(next, NodePath.join(partitions, "install.1"));

        const { entries, fingerprints } = readViteCacheDb(NodePath.join(next!, "v23", "cache.db"));
        const keptKeySet = new Set(entries.map((entry) => entry.key));
        // Only the newest entries that fit in what a rollover keeps are retained.
        assert.isAbove(entries.length, 0);
        assert.isBelow(entries.length, 4);
        assert.isTrue(keptKeySet.has("entry-4"));
        assert.isFalse(keptKeySet.has("entry-1"));
        // Zero dangling task_fingerprints: every fingerprint points to a retained cache_entries row.
        assert.strictEqual(fingerprints.length, entries.length);
        for (const fp of fingerprints) {
          assert.isTrue(keptKeySet.has(fp.entryKey));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains newest unreferenced entries when active entries leave room in the target budget",
    () =>
      Effect.gen(function* () {
        const partitions = NodePath.join(yield* withTempDir, "tests");
        const oldPartition = NodePath.join(partitions, "install.0");
        const payload = (label: string) => Buffer.alloc(20 * 1024, label.charCodeAt(0));
        const sourceFile = createViteCacheDb(oldPartition, "v23", [
          { key: "branch-old", value: payload("1") },
          { key: "branch-mid", value: payload("2") },
          { task: "task-a", key: "active-a", value: payload("a") },
          { key: "branch-new", value: payload("3") },
          { key: "branch-newest", value: payload("4") },
        ]);
        // Of a ~100 KiB source, active-a and the newest of the others fit; branch-old does not.
        const limit = NodeFS.statSync(sourceFile).size;
        const next = yield* testCachePartition(partitions, "install", limit);
        assert.strictEqual(next, NodePath.join(partitions, "install.1"));

        const { entries, fingerprints } = readViteCacheDb(NodePath.join(next!, "v23", "cache.db"));
        const keptKeys = entries.map((entry) => entry.key);
        assert.isTrue(keptKeys.includes("active-a"));
        assert.isTrue(keptKeys.includes("branch-newest"));
        assert.isFalse(keptKeys.includes("branch-old"));
        assert.deepStrictEqual(fingerprints, [{ task: "task-a", entryKey: "active-a" }]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back cleanly to an empty next generation when rollover source is corrupt or limit is below SQLite overhead",
    () =>
      Effect.gen(function* () {
        const partitions = NodePath.join(yield* withTempDir, "tests");
        const corruptDir = NodePath.join(partitions, "corrupt.0", "v23");
        NodeFS.mkdirSync(corruptDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(corruptDir, "cache.db"), "not-a-sqlite-database");

        const nextCorrupt = yield* testCachePartition(partitions, "corrupt", 16);
        assert.strictEqual(nextCorrupt, NodePath.join(partitions, "corrupt.1"));
        assert.isFalse(NodeFS.existsSync(NodePath.join(nextCorrupt!, "v23", "cache.db")));

        // Valid DB, but limit is smaller than SQLite's minimum file size.
        const tinyDir = NodePath.join(partitions, "tiny.0");
        createViteCacheDb(tinyDir, "v23", [{ task: "t", key: "k", value: "v" }]);
        const nextTiny = yield* testCachePartition(partitions, "tiny", 1024);
        assert.strictEqual(nextTiny, NodePath.join(partitions, "tiny.1"));
        assert.isFalse(NodeFS.existsSync(NodePath.join(nextTiny!, "v23", "cache.db")));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips rewriting identical rows during unseeded concurrent publish to avoid bloating cache.db",
    () =>
      Effect.gen(function* () {
        const root = yield* withTempDir;
        const shared = NodePath.join(root, "shared");
        const cache = NodePath.join(root, "private");
        const payload = Buffer.alloc(64 * 1024, 0x41);
        const sharedFile = createViteCacheDb(shared, "v23", [
          { task: "task-1", key: "entry-1", value: payload },
          { task: "task-2", key: "entry-2", value: payload },
        ]);

        // Record original rowids in shared before an unseeded publish of identical rows plus one new row.
        const readRowIds = () => {
          using db = new NodeSqlite.DatabaseSync(sharedFile, { readOnly: true });
          return db
            .prepare("SELECT rowid, CAST(key AS TEXT) AS key FROM cache_entries ORDER BY key ASC")
            .all()
            .map((row) => [String(row.key), Number(row.rowid)] as const);
        };
        const beforeRowIds = readRowIds();

        // Simulate a concurrent cold run whose private cache was not seeded from shared:
        // entry-1/entry-2 are identical, task-2 moves to a new fingerprint entry-3, and entry-3 is new.
        createViteCacheDb(cache, "v23", [
          { task: "task-1", key: "entry-1", value: payload },
          { key: "entry-2", value: payload },
          { task: "task-2", key: "entry-3", value: Buffer.from("fresh") },
        ]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const unseeded = NodePath.join(root, "unseeded");
            yield* stageTestCache(shared, unseeded, Effect.succeed([]));
            // Replace the seeded copy, as a run that started before shared was populated has.
            NodeFS.cpSync(cache, unseeded, { recursive: true });
          }),
        );

        const afterRowIds = readRowIds();
        // Identical cache_entries rows kept their exact original rowids (not rewritten), while
        // the new entry was inserted and mutable task_fingerprints updated task-2 -> entry-3.
        assert.deepStrictEqual(afterRowIds.slice(0, 2), beforeRowIds);
        assert.strictEqual(afterRowIds.length, 3);
        assert.strictEqual(afterRowIds[2]![0], "entry-3");
        const { fingerprints } = readViteCacheDb(sharedFile);
        assert.deepStrictEqual(fingerprints, [
          { task: "task-1", entryKey: "entry-1" },
          { task: "task-2", entryKey: "entry-3" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds total compacted bytes across multiple Vite+ cache versions on rollover without leaving temp dirs",
    () =>
      Effect.gen(function* () {
        const partitions = NodePath.join(yield* withTempDir, "tests");
        const oldPartition = NodePath.join(partitions, "install.0");
        const payload = (label: string) => Buffer.alloc(24 * 1024, label.charCodeAt(0));
        const v18File = createViteCacheDb(oldPartition, "v18", [
          { task: "old-1", key: "v18-1", value: payload("a") },
          { task: "old-2", key: "v18-2", value: payload("b") },
        ]);
        const v23File = createViteCacheDb(oldPartition, "v23", [
          { task: "new-1", key: "v23-1", value: payload("c") },
          { task: "new-2", key: "v23-2", value: payload("d") },
        ]);
        // Mark v23 newer so rollover prioritizes it first.
        NodeFS.utimesSync(v18File, 1_700_000_000, 1_700_000_000);
        NodeFS.utimesSync(v23File, 1_700_000_100, 1_700_000_100);
        const totalSize = NodeFS.statSync(v18File).size + NodeFS.statSync(v23File).size;

        const next = yield* testCachePartition(partitions, "install", totalSize);
        assert.strictEqual(next, NodePath.join(partitions, "install.1"));
        assert.isFalse(NodeFS.existsSync(`${next!}.rollover.tmp`));

        const nextV23 = NodePath.join(next!, "v23", "cache.db");
        const nextV18 = NodePath.join(next!, "v18", "cache.db");
        assert.isTrue(NodeFS.existsSync(nextV23));
        const combinedSize =
          NodeFS.statSync(nextV23).size +
          (NodeFS.existsSync(nextV18) ? NodeFS.statSync(nextV18).size : 0);
        assert.isBelow(combinedSize, totalSize);
        // Subsequent call reuses install.1 cleanly.
        assert.strictEqual(yield* testCachePartition(partitions, "install", totalSize), next);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
