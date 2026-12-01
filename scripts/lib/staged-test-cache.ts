// @effect-diagnostics nodeBuiltinImport:off - snapshots and merges Vite+'s versioned SQLite cache.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

const databaseName = "cache.db";

const SQLITE_BUSY = 5;
const SQLITE_NOTADB = 26;
export const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error && "errcode" in cause && cause.errcode === SQLITE_BUSY;
export const isSqliteNotADb = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === SQLITE_NOTADB) ||
    ("errstr" in cause &&
      typeof cause.errstr === "string" &&
      /not a database/i.test(cause.errstr)) ||
    /not a database/i.test(cause.message));

// Commit one header page on a 0-byte lock file so subsequent opens never race an empty file plus
// hot rollback journal (SQLITE_NOTADB on macOS under load). If another run acquires the lock during
// the brief COMMIT -> BEGIN EXCLUSIVE window, the caller handles SQLITE_BUSY / SQLITE_NOTADB.
export function ensureSqliteHeader(db: NodeSqlite.DatabaseSync, file: string) {
  if (NodeFS.statSync(file, { throwIfNoEntry: false })?.size === 0) {
    db.exec("PRAGMA user_version = 1; COMMIT; BEGIN EXCLUSIVE;");
  }
}

function cacheVersions(cache: string) {
  if (!NodeFS.existsSync(cache)) return [];
  return NodeFS.readdirSync(cache, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && NodeFS.existsSync(NodePath.join(cache, entry.name, databaseName)),
    )
    .map((entry) => entry.name);
}

function seedVersion(source: string, destination: string, seed: string) {
  NodeFS.mkdirSync(seed, { recursive: true });
  const snapshot = NodePath.join(seed, databaseName);
  NodeFS.mkdirSync(destination, { recursive: true });
  const file = NodePath.join(destination, databaseName);
  try {
    using database = new NodeSqlite.DatabaseSync(NodePath.join(source, databaseName), {
      readOnly: true,
    });
    database.exec("PRAGMA busy_timeout = 10000");
    database.prepare("VACUUM INTO ?").run(snapshot);
    NodeFS.copyFileSync(snapshot, file, NodeFS.constants.COPYFILE_FICLONE);
  } catch (error) {
    NodeFS.rmSync(snapshot, { force: true });
    NodeFS.rmSync(file, { force: true });
    throw error;
  }
}

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

function tableColumns(
  database: NodeSqlite.DatabaseSync,
  schema: "main" | "src",
  table: string,
): { readonly names: Array<string>; readonly primaryKeys: Array<string> } {
  const rows = database.prepare(`PRAGMA ${schema}.table_info(${quoteIdentifier(table)})`).all();
  const names: Array<string> = [];
  const pks: Array<{ readonly order: number; readonly name: string }> = [];
  for (const row of rows) {
    if (typeof row.name !== "string") continue;
    names.push(row.name);
    const pk = Number(row.pk ?? 0);
    if (pk > 0) pks.push({ order: pk, name: row.name });
  }
  pks.sort((left, right) => left.order - right.order);
  return { names, primaryKeys: pks.map((entry) => entry.name) };
}

function publishVersion(source: string, destination: string, seed: string) {
  NodeFS.mkdirSync(destination, { recursive: true });
  using database = new NodeSqlite.DatabaseSync(NodePath.join(destination, databaseName));
  database.exec("PRAGMA busy_timeout = 60000");
  database.prepare("ATTACH DATABASE ? AS p").run(NodePath.join(source, databaseName));
  const snapshot = NodePath.join(seed, databaseName);
  const seeded = NodeFS.existsSync(snapshot);
  if (seeded) database.prepare("ATTACH DATABASE ? AS seed").run(snapshot);
  database.exec("BEGIN IMMEDIATE");
  const sharedTable = database.prepare(
    "SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?",
  );
  const tables = database.prepare(
    "SELECT name, sql FROM p.sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
  );
  for (const { name, sql } of tables.all()) {
    if (typeof name !== "string" || typeof sql !== "string") {
      throw new Error("Invalid test cache table schema");
    }
    const existing = sharedTable.get(name);
    if (existing === undefined) database.exec(sql);
    else if (existing.sql !== sql) throw new Error(`Schema differs for table ${name}`);

    const table = quoteIdentifier(name);
    const seededSchema = seeded
      ? database
          .prepare("SELECT sql FROM seed.sqlite_schema WHERE type = 'table' AND name = ?")
          .get(name)
      : undefined;
    const useSeedDiff = seededSchema !== undefined && seededSchema.sql === sql;

    if (existing !== undefined) {
      const { names, primaryKeys } = tableColumns(database, "main", name);
      if (primaryKeys.length > 0) {
        const cols = names.map(quoteIdentifier).join(", ");
        const diffCols = names.map((col) => `diff.${quoteIdentifier(col)}`).join(", ");
        const pkSet = new Set(primaryKeys);
        const predicates = [
          ...primaryKeys.map((col) => `m.${quoteIdentifier(col)} = diff.${quoteIdentifier(col)}`),
          ...names
            .filter((col) => !pkSet.has(col))
            .map((col) => `m.${quoteIdentifier(col)} IS diff.${quoteIdentifier(col)}`),
        ].join(" AND ");
        const difference = useSeedDiff ? ` EXCEPT SELECT ${cols} FROM seed.${table}` : "";
        database.exec(
          `INSERT OR REPLACE INTO main.${table} (${cols}) SELECT ${diffCols} FROM (SELECT ${cols} FROM p.${table}${difference}) AS diff WHERE NOT EXISTS (SELECT 1 FROM main.${table} AS m WHERE ${predicates})`,
        );
        continue;
      }
    }

    const difference = useSeedDiff ? ` EXCEPT SELECT * FROM seed.${table}` : "";
    database.exec(`INSERT OR REPLACE INTO main.${table} SELECT * FROM p.${table}${difference}`);
  }
  database.exec("COMMIT");
}

const isWithoutRowId = (sql: string) => /\bWITHOUT\s+ROWID\b/i.test(sql);

function hasKeyValueColumns(database: NodeSqlite.DatabaseSync, table: string): boolean {
  const { names } = tableColumns(database, "src", table);
  return names.length === 2 && names.includes("key") && names.includes("value");
}

/**
 * Copies the newest entries from `source/cache.db` into `destination/cache.db` within `targetBytes`
 * (and strictly below `maxBytes` on disk), prioritizing `task_fingerprints`-referenced entries.
 */
function compactVersion(
  source: string,
  destination: string,
  targetBytes: number,
  maxBytes: number,
): number {
  if (targetBytes <= 0 || maxBytes <= 0) return 0;
  NodeFS.mkdirSync(destination, { recursive: true });
  const file = NodePath.join(destination, databaseName);
  const tmpFile = `${file}.compact.tmp`;
  NodeFS.rmSync(tmpFile, { force: true });
  try {
    let retainedRows = 0;
    {
      using out = new NodeSqlite.DatabaseSync(tmpFile);
      out.exec(
        "PRAGMA busy_timeout = 60000; PRAGMA main.journal_mode = OFF; PRAGMA main.synchronous = OFF;",
      );
      out.prepare("ATTACH DATABASE ? AS src").run(NodePath.join(source, databaseName));
      out.exec("BEGIN");
      const userVersion = Number(out.prepare("PRAGMA src.user_version").get()?.user_version ?? 0);
      if (Number.isSafeInteger(userVersion) && userVersion > 0) {
        out.exec(`PRAGMA main.user_version = ${userVersion}`);
      }
      const rawTables = out
        .prepare(
          "SELECT name, sql FROM src.sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
        )
        .all();
      const tables: Array<{ readonly name: string; readonly sql: string }> = [];
      for (const row of rawTables) {
        if (typeof row.name !== "string" || typeof row.sql !== "string") {
          throw new Error("Invalid test cache table schema");
        }
        tables.push({ name: row.name, sql: row.sql });
      }
      if (tables.length > 0) {
        for (const { sql } of tables) out.exec(sql);
        let remaining = targetBytes;
        const handled = new Set<string>();
        const tableByName = new Map(tables.map((table) => [table.name, table.sql]));
        const cacheEntriesSql = tableByName.get("cache_entries");
        const taskFingerprintsSql = tableByName.get("task_fingerprints");

        if (
          cacheEntriesSql !== undefined &&
          taskFingerprintsSql !== undefined &&
          !isWithoutRowId(cacheEntriesSql) &&
          !isWithoutRowId(taskFingerprintsSql) &&
          hasKeyValueColumns(out, "cache_entries") &&
          hasKeyValueColumns(out, "task_fingerprints")
        ) {
          const candidates = out
            .prepare(
              `SELECT
                c.rowid AS id,
                COALESCE(OCTET_LENGTH(c.key), 0)
                  + COALESCE(OCTET_LENGTH(c.value), 0)
                  + COALESCE(tf.tfBytes, 0) AS bytes,
                CASE WHEN tf.tfCount > 0 THEN 0 ELSE 1 END AS tier
              FROM src.cache_entries c
              LEFT JOIN (
                SELECT
                  value AS entryKey,
                  COUNT(*) AS tfCount,
                  SUM(
                    COALESCE(OCTET_LENGTH(key), 0)
                      + COALESCE(OCTET_LENGTH(value), 0)
                  ) AS tfBytes
                FROM src.task_fingerprints
                GROUP BY value
              ) tf ON tf.entryKey = c.key
              ORDER BY tier ASC, c.rowid DESC`,
            )
            .all();
          const keptIds: Array<number> = [];
          for (const row of candidates) {
            const bytes = Number(row.bytes ?? 0);
            if (bytes > remaining) continue;
            remaining -= bytes;
            keptIds.push(Number(row.id));
          }
          if (keptIds.length > 0) {
            out.exec("CREATE TEMP TABLE keep_ids (id INTEGER PRIMARY KEY)");
            const insertId = out.prepare("INSERT INTO keep_ids (id) VALUES (?)");
            for (const id of keptIds) insertId.run(id);
            out.exec(
              "INSERT INTO main.cache_entries (key, value) SELECT c.key, c.value FROM src.cache_entries c JOIN temp.keep_ids k ON k.id = c.rowid ORDER BY c.rowid ASC",
            );
            out.exec(
              "INSERT INTO main.task_fingerprints (key, value) SELECT t.key, t.value FROM src.task_fingerprints t WHERE EXISTS (SELECT 1 FROM main.cache_entries c WHERE c.key = t.value) ORDER BY t.rowid ASC",
            );
            out.exec("DROP TABLE temp.keep_ids");
            retainedRows += keptIds.length;
          }
          handled.add("cache_entries");
          handled.add("task_fingerprints");
        }

        for (const { name, sql } of tables) {
          if (handled.has(name) || remaining <= 0) continue;
          const { names } = tableColumns(out, "src", name);
          if (names.length === 0) continue;
          const quoted = quoteIdentifier(name);
          const cols = names.map(quoteIdentifier).join(", ");
          const bytesExpr = names
            .map((col) => `COALESCE(OCTET_LENGTH(${quoteIdentifier(col)}), 0)`)
            .join(" + ");
          if (!isWithoutRowId(sql)) {
            const candidates = out
              .prepare(
                `SELECT rowid AS id, (${bytesExpr}) AS bytes FROM src.${quoted} ORDER BY rowid DESC`,
              )
              .all();
            const keptIds: Array<number> = [];
            for (const row of candidates) {
              const bytes = Number(row.bytes ?? 0);
              if (bytes > remaining) continue;
              remaining -= bytes;
              keptIds.push(Number(row.id));
            }
            if (keptIds.length > 0) {
              out.exec("CREATE TEMP TABLE keep_ids (id INTEGER PRIMARY KEY)");
              const insertId = out.prepare("INSERT INTO keep_ids (id) VALUES (?)");
              for (const id of keptIds) insertId.run(id);
              out.exec(
                `INSERT INTO main.${quoted} (${cols}) SELECT ${names.map((col) => `t.${quoteIdentifier(col)}`).join(", ")} FROM src.${quoted} t JOIN temp.keep_ids k ON k.id = t.rowid ORDER BY t.rowid ASC`,
              );
              out.exec("DROP TABLE temp.keep_ids");
              retainedRows += keptIds.length;
            }
          } else {
            const rows = out
              .prepare(`SELECT ${cols}, (${bytesExpr}) AS __row_bytes FROM src.${quoted}`)
              .iterate();
            const placeholders = names.map(() => "?").join(", ");
            const insertRow = out.prepare(
              `INSERT OR REPLACE INTO main.${quoted} (${cols}) VALUES (${placeholders})`,
            );
            for (const row of rows) {
              const bytes = Number(row.__row_bytes ?? 0);
              if (bytes > remaining) continue;
              remaining -= bytes;
              insertRow.run(...names.map((col) => row[col] as NodeSqlite.SQLInputValue));
              retainedRows += 1;
            }
          }
        }

        const indexes = out
          .prepare("SELECT sql FROM src.sqlite_schema WHERE type = 'index' AND sql IS NOT NULL")
          .all();
        for (const index of indexes) {
          if (typeof index.sql === "string") out.exec(index.sql);
        }
      }
      out.exec("COMMIT");
      out.exec("DETACH DATABASE src");
    }

    const compactedSize =
      retainedRows > 0 ? (NodeFS.statSync(tmpFile, { throwIfNoEntry: false })?.size ?? 0) : 0;
    if (compactedSize > 0 && compactedSize < maxBytes) {
      NodeFS.renameSync(tmpFile, file);
      return compactedSize;
    }
    NodeFS.rmSync(tmpFile, { force: true });
    try {
      NodeFS.rmdirSync(destination);
    } catch {
      // Destination may already contain other files or not exist.
    }
    return 0;
  } catch (error) {
    NodeFS.rmSync(tmpFile, { force: true });
    try {
      NodeFS.rmdirSync(destination);
    } catch {
      // Ignore cleanup errors on destination directory.
    }
    throw error;
  }
}

const transferCache = Effect.fn("checkChanged.transferTestCache")(
  function* (
    from: string,
    to: string,
    seed: string,
    transfer: (source: string, destination: string, seed: string) => void,
    action: "seed" | "publish",
  ) {
    const versions = yield* Effect.try({ try: () => cacheVersions(from), catch: String });
    for (const version of versions) {
      yield* Effect.try({
        try: () =>
          transfer(
            NodePath.join(from, version),
            NodePath.join(to, version),
            NodePath.join(seed, version),
          ),
        catch: String,
      }).pipe(
        Effect.catch((error) =>
          Console.warn(`Could not ${action} test cache ${version}: ${error}`),
        ),
      );
    }
  },
  (effect, _from, _to, _seed, _transfer, action) =>
    effect.pipe(Effect.catch((error) => Console.warn(`Could not ${action} test cache: ${error}`))),
);

// Longer than any run lasts, so no running test step loses the partition it seeded from.
const unusedPartitionLimit = 3 * 24 * 60 * 60 * 1000;
// A run holds the lock for milliseconds, so one that finds it taken gets it soon. One held longer
// than the wait belongs to a stalled run, and this run keeps its own cache rather than wait on it.
const partitionLockRetry = "100 millis";
const partitionLockWaitMillis = 60_000;

// The lock is an exclusive transaction on this file, which the OS releases with its process.
function tryLockPartitions(partitions: string) {
  NodeFS.mkdirSync(partitions, { recursive: true });
  const file = `${partitions}.sqlite`;
  let lock: NodeSqlite.DatabaseSync | undefined;
  try {
    lock = new NodeSqlite.DatabaseSync(file);
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    ensureSqliteHeader(lock, file);
    return lock;
  } catch (cause) {
    lock?.close();
    if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return undefined;
    throw cause;
  }
}

const holdPartitionLock = Effect.fnUntraced(function* (partitions: string) {
  const deadline = (yield* Clock.currentTimeMillis) + partitionLockWaitMillis;
  for (;;) {
    const lock = yield* Effect.uninterruptible(
      Effect.try({ try: () => tryLockPartitions(partitions), catch: String }).pipe(
        Effect.tap((lock) =>
          lock ? Effect.addFinalizer(() => Effect.sync(() => lock.close())) : Effect.void,
        ),
      ),
    );
    if (lock) return;
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* Effect.fail("another run has held its lock for a minute");
    }
    yield* Effect.sleep(partitionLockRetry);
  }
});

// A single full-repo check:changed run writes ~320-380 MiB into cache.db. Keeping the partition
// limit at 1 GiB holds 2-3 full runs before rollover, and rollover compacts the newest entries
// (half the limit) into the next generation rather than starting empty.
export const PARTITION_BYTES_LIMIT = 1024 * 1024 * 1024;

const cacheBytes = (partition: string) =>
  cacheVersions(partition).reduce(
    (total, version) =>
      total + NodeFS.statSync(NodePath.join(partition, version, databaseName)).size,
    0,
  );

/**
 * Every task key holds the install, so each install's partitions serve every commit. A run that
 * cannot lock or mark its partition gets none, since another run may remove it as unused while
 * this one copies; a Windows removal that another run's open database blocks waits for a later run.
 */
export const testCachePartition = Effect.fn("checkChanged.testCachePartition")(
  function* (partitions: string, install: string, limit = PARTITION_BYTES_LIMIT) {
    yield* holdPartitionLock(partitions);
    const now = yield* Clock.currentTimeMillis;
    const { name, partition, previous, full, others } = yield* Effect.try({
      try: () => {
        const entries = NodeFS.readdirSync(partitions);
        const generations = entries.flatMap((entry) => {
          const generation = entry.startsWith(`${install}.`) ? entry.slice(install.length + 1) : "";
          return /^(?:0|[1-9][0-9]*)$/.test(generation) ? [Number(generation)] : [];
        });
        const newest = Math.max(0, ...generations);
        const previous = NodePath.join(partitions, `${install}.${newest}`);
        const full = cacheBytes(previous) >= limit;
        const name = `${install}.${full ? newest + 1 : newest}`;
        const partition = NodePath.join(partitions, name);
        if (!full) NodeFS.mkdirSync(partition, { recursive: true });
        return {
          name,
          partition,
          previous,
          full,
          others: entries.filter((entry) => entry !== name),
        };
      },
      catch: String,
    });
    if (full) {
      // Stage compaction into a non-numeric sibling directory so an interruption or crash mid-copy
      // never leaves an empty generation directory shadowing the previous partition.
      const staged = `${partition}.rollover.tmp`;
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            NodeFS.rmSync(staged, { recursive: true, force: true });
            NodeFS.mkdirSync(staged, { recursive: true });
            return staged;
          },
          catch: String,
        }),
        (dir) =>
          Effect.sync(() => {
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
      );
      const versions = yield* Effect.try({
        try: () =>
          cacheVersions(previous)
            .map((version) => ({
              version,
              mtimeMs:
                NodeFS.statSync(NodePath.join(previous, version, databaseName), {
                  throwIfNoEntry: false,
                })?.mtimeMs ?? 0,
            }))
            .toSorted((left, right) => right.mtimeMs - left.mtimeMs)
            .map((entry) => entry.version),
        catch: String,
      }).pipe(
        Effect.catch((error) =>
          Console.warn(`Could not list test cache versions for rollover: ${error}`).pipe(
            Effect.as([] as Array<string>),
          ),
        ),
      );
      let remainingTarget = Math.floor(limit / 2);
      let remainingDisk = limit;
      for (const version of versions) {
        if (remainingTarget <= 0 || remainingDisk <= 0) break;
        const written = yield* Effect.try({
          try: () =>
            compactVersion(
              NodePath.join(previous, version),
              NodePath.join(staged, version),
              remainingTarget,
              remainingDisk,
            ),
          catch: String,
        }).pipe(
          Effect.catch((error) =>
            Console.warn(`Could not compact test cache ${version} on rollover: ${error}`).pipe(
              Effect.as(0),
            ),
          ),
        );
        remainingTarget -= written;
        remainingDisk -= written;
      }
      yield* Effect.try({
        try: () => {
          NodeFS.renameSync(staged, partition);
        },
        catch: String,
      });
    }
    yield* Effect.try({
      try: () => {
        NodeFS.utimesSync(partition, now / 1000, now / 1000);
      },
      catch: String,
    });
    for (const entry of others) {
      const other = NodePath.join(partitions, entry);
      yield* Effect.try({
        try: () => {
          const used = NodeFS.statSync(other, { throwIfNoEntry: false })?.mtimeMs ?? now;
          if (now - used > unusedPartitionLimit) {
            NodeFS.rmSync(other, { recursive: true, force: true });
          }
        },
        catch: String,
      }).pipe(
        Effect.catch((error) => Console.warn(`Could not remove test cache ${entry}: ${error}`)),
      );
    }
    return NodePath.join(partitions, name);
  },
  (effect, _partitions, install, _limit?: number) =>
    effect.pipe(
      Effect.scoped,
      Effect.catch((error) =>
        Console.warn(
          `Could not prepare test cache ${install}, so this run keeps its own: ${error}`,
        ).pipe(Effect.as(undefined)),
      ),
    ),
);

/**
 * `changes` names what changed among the test step's inputs since it started; any change keeps the
 * run's results out of the shared cache. `finish` answers with those names, none when it published.
 */
export const stageTestCache = Effect.fn("checkChanged.stageTestCache")(function* <E, R>(
  shared: string | undefined,
  cache: string,
  changes: Effect.Effect<ReadonlyArray<string>, E, R>,
) {
  const seed = `${cache}.seed`;
  if (shared !== undefined) yield* transferCache(shared, cache, seed, seedVersion, "seed");
  const finish = yield* Effect.cached(
    (shared === undefined
      ? changes
      : changes.pipe(
          Effect.tap((changed) =>
            changed.length === 0
              ? transferCache(cache, shared, seed, publishVersion, "publish")
              : Effect.void,
          ),
        )
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed([`the test inputs, which could not be compared: ${String(error)}`]),
      ),
      Effect.uninterruptible,
    ),
  );
  yield* Effect.addFinalizer(() => finish);
  return { finish };
});
