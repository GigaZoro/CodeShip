// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { drainGateReports } from "../failures/gateReports.ts";
import { landingAttemptRef } from "../failures/requiredOperation.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect(
  "uses queued landing reports before backfill and acknowledges them only after upgrade",
  () =>
    Effect.gen(function* () {
      using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "queued-landing-"));
      const dbPath = NodePath.join(temp.path, "state.sqlite");
      const folder = NodePath.join(temp.path, "gate-reports");
      NodeFS.mkdirSync(folder);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toCodeShipMigrationInclusive: 100 });
        for (const [slot, task] of ["failed", "conflict"].entries()) {
          const conflict = task === "conflict";
          const stamp = (yield* sql<{
            stamp: string;
          }>`SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS stamp`)[0]!.stamp;
          yield* sql`INSERT INTO command_runs (task_id,thread_id,run_id,command,cwd,directory,status,exit_code,started_at,deadline_at,ended_at,required_operation)
          VALUES (${task},'thread','run','node landing-turn.cjs land',${temp.path},${temp.path},'exited',1,${stamp},${stamp},${stamp},'landing')`;
          NodeFS.writeFileSync(
            NodePath.join(folder, slot + ".json"),
            JSON.stringify({
              attemptId: (conflict ? "landing-conflict:" : "landing:") + landingAttemptRef(task),
              producer: "codeship_gate",
              stage: "landing",
              class: conflict ? "cancelled" : "required_operation_failed",
              code: "exit_1",
              occurredAt: stamp,
            }),
          );
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const open = () =>
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
      yield* Effect.void.pipe(Effect.provide(open()));
      assert.deepEqual(NodeFS.readdirSync(folder).sort(), ["0.json", "1.json"]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const check = Effect.gen(function* () {
          assert.deepEqual(yield* sql`SELECT class,code FROM failure_events ORDER BY class`, [
            { class: "cancelled", code: "exit_1" },
            { class: "required_operation_failed", code: "exit_1" },
          ]);
          assert.deepEqual(yield* sql`SELECT reason FROM failure_deadletter`, []);
        });
        yield* check;
        yield* drainGateReports(fs, path, sql, temp.path);
        yield* check;
        assert.deepEqual(NodeFS.readdirSync(folder), []);
      }).pipe(Effect.provide(open()));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a T3 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = Math.max(...migrationManifest.map(([id]) => id)) - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
const readMemorySessionPragmas = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const foreignKeys = yield* sql`PRAGMA foreign_keys`.values;
  const busyTimeout = yield* sql`PRAGMA busy_timeout`.values;
  const tempStore = yield* sql`PRAGMA temp_store`.values;
  return {
    foreignKeys: foreignKeys[0]?.[0],
    busyTimeout: busyTimeout[0]?.[0],
    tempStore: tempStore[0]?.[0],
  };
});

it.effect("applies session pragmas on layerMemory and layerMemoryFromSnapshot", () =>
  Effect.gen(function* () {
    const expected = { foreignKeys: 1, busyTimeout: 5000, tempStore: 2 };

    // First instantiation warms the cached migrated snapshot; second exercises deserialization.
    assert.deepEqual(
      yield* readMemorySessionPragmas.pipe(Effect.provide(SqlitePersistence.layerMemory)),
      expected,
    );
    assert.deepEqual(
      yield* readMemorySessionPragmas.pipe(Effect.provide(SqlitePersistence.layerMemory)),
      expected,
    );

    const seed = new NodeSqlite.DatabaseSync(":memory:");
    let snapshot: Uint8Array;
    try {
      seed.exec("CREATE TABLE seeded_rows(id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
      seed.exec("INSERT INTO seeded_rows VALUES (1, 'from-snapshot')");
      snapshot = (seed as unknown as { serialize(): Uint8Array }).serialize();
    } finally {
      seed.close();
    }

    const fromSnapshot = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pragmas = yield* readMemorySessionPragmas;
      const rows = yield* sql<{ readonly id: number; readonly label: string }>`
        SELECT id, label FROM seeded_rows
      `;
      return { pragmas, rows };
    }).pipe(Effect.provide(SqlitePersistence.layerMemoryFromSnapshot(snapshot)));

    assert.deepEqual(fromSnapshot.pragmas, expected);
    assert.deepEqual(fromSnapshot.rows, [{ id: 1, label: "from-snapshot" }]);
  }),
);

it.effect("isolates mutations across separate layerMemory instantiations", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO shared_setting_versions (setting_key, kind, value_json, updated_at, origin, pending)
        VALUES ('theme', 'local', '"dark"', '2026-11-28T00:00:00.000Z', 'db-1', 0)
      `;
      yield* sql`CREATE TABLE db1_only(id INTEGER PRIMARY KEY)`;
      const count = yield* sql`SELECT COUNT(*) FROM shared_setting_versions`.values;
      assert.deepEqual(count, [[1]]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const count = yield* sql`SELECT COUNT(*) FROM shared_setting_versions`.values;
      assert.deepEqual(count, [[0]]);
      const leakedTables = yield* sql`
        SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'db1_only'
      `.values;
      assert.deepEqual(leakedTables, []);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);
