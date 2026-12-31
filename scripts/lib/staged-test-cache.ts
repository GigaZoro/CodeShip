// @effect-diagnostics nodeBuiltinImport:off - snapshots and merges Vite+'s versioned SQLite cache.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

export const databaseName = "cache.db";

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

export function cacheVersions(cache: string) {
  if (!NodeFS.existsSync(cache)) return [];
  return NodeFS.readdirSync(cache, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && NodeFS.existsSync(NodePath.join(cache, entry.name, databaseName)),
    )
    .map((entry) => entry.name);
}

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;
const isWithoutRowId = (sql: string) => /\bWITHOUT\s+ROWID\b/i.test(sql);

// Triggers in a run's private copy log each row Vite+ writes, so a publish sends only the run's own
// rows. Vite+ ignores the extra table, and the shared cache never receives it.
const changeLog = "t3_changed_rows";
const changeTrigger = (table: string, event: "INSERT" | "UPDATE") =>
  `${changeLog}_${event.toLowerCase()}:${table}`;

function cacheTables(database: NodeSqlite.DatabaseSync, schema: "main" | "p" | "src") {
  return database
    .prepare(
      `SELECT name, sql FROM ${schema}.sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name <> '${changeLog}'`,
    )
    .all()
    .map(({ name, sql }) => {
      if (typeof name !== "string" || typeof sql !== "string") {
        throw new Error("Invalid test cache table schema");
      }
      return { name, sql };
    });
}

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

/**
 * Starts logging the rows Vite+ inserts or updates in each table not yet tracked. The rows such a
 * table already holds are the shared cache's in a copy just seeded, and this run's otherwise.
 */
function trackChanges(database: NodeSqlite.DatabaseSync, existing: "seeded" | "this run's") {
  const trigger = database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
  );
  const untracked = () =>
    cacheTables(database, "main").filter(
      ({ name }) => trigger.get(changeTrigger(name, "INSERT")) === undefined,
    );
  // Vite+ creates its tables before it writes, so a database without them is still its to set up.
  if (untracked().length === 0) return;
  database.exec("BEGIN IMMEDIATE");
  database.exec(
    `CREATE TABLE IF NOT EXISTS ${changeLog} (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, id INTEGER NOT NULL)`,
  );
  for (const { name, sql } of untracked()) {
    if (isWithoutRowId(sql)) throw new Error(`Table ${name} has no rowid to track its changes by`);
    const table = quoteIdentifier(name);
    for (const event of ["INSERT", "UPDATE"] as const) {
      database.exec(
        `CREATE TRIGGER ${quoteIdentifier(changeTrigger(name, event))} AFTER ${event} ON ${table} BEGIN INSERT INTO ${changeLog} (tbl, id) VALUES (${quoteLiteral(name)}, NEW.rowid); END`,
      );
    }
    if (existing === "this run's") {
      database.exec(
        `INSERT INTO ${changeLog} (tbl, id) SELECT ${quoteLiteral(name)}, rowid FROM ${table}`,
      );
    }
  }
  database.exec("COMMIT");
}

export function seedVersion(source: string, destination: string) {
  NodeFS.mkdirSync(destination, { recursive: true });
  const file = NodePath.join(destination, databaseName);
  try {
    {
      using database = new NodeSqlite.DatabaseSync(NodePath.join(source, databaseName), {
        readOnly: true,
      });
      database.exec("PRAGMA busy_timeout = 10000");
      database.prepare("VACUUM INTO ?").run(file);
    }
    using database = new NodeSqlite.DatabaseSync(file);
    trackChanges(database, "seeded");
  } catch (error) {
    NodeFS.rmSync(file, { force: true });
    throw error;
  }
}

/** Tracks the private version's new tables and answers the last change its log holds. */
function lastChange(source: string, busyMillis: number) {
  using database = new NodeSqlite.DatabaseSync(NodePath.join(source, databaseName));
  database.exec(`PRAGMA busy_timeout = ${busyMillis}`);
  trackChanges(database, "this run's");
  const logged = database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(changeLog);
  return logged === undefined
    ? 0
    : Number(database.prepare(`SELECT max(seq) AS seq FROM ${changeLog}`).get()?.seq ?? 0);
}

/**
 * Copies the private rows whose last logged change falls in (`after`, `through`] into the shared
 * version, skipping rows it already holds as they are. A row changed again since `through` waits
 * for the next publish, so what is sent is what the input check before it covered.
 */
function publishChanges(
  source: string,
  destination: string,
  after: number,
  through: number,
  busyMillis: number,
) {
  NodeFS.mkdirSync(destination, { recursive: true });
  using database = new NodeSqlite.DatabaseSync(NodePath.join(destination, databaseName));
  database.exec(`PRAGMA busy_timeout = ${busyMillis}`);
  // Read-only, so the immediate transaction only reads the private copy Vite+ is still writing. It
  // must be immediate: SQLite does not wait for a lock a transaction that has already read asks for.
  database
    .prepare("ATTACH DATABASE ? AS p")
    .run(`${NodeURL.pathToFileURL(NodePath.join(source, databaseName)).href}?mode=ro`);
  database.exec("BEGIN IMMEDIATE");
  const sharedTable = database.prepare(
    "SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?",
  );
  for (const { name, sql } of cacheTables(database, "p")) {
    const existing = sharedTable.get(name);
    if (existing === undefined) database.exec(sql);
    else if (existing.sql !== sql) throw new Error(`Schema differs for table ${name}`);

    const table = quoteIdentifier(name);
    const { names, primaryKeys } = tableColumns(database, "main", name);
    const cols = names.map(quoteIdentifier).join(", ");
    const pkSet = new Set(primaryKeys);
    const same = names
      .map((col) =>
        pkSet.has(col)
          ? `m.${quoteIdentifier(col)} = changed.${quoteIdentifier(col)}`
          : `m.${quoteIdentifier(col)} IS changed.${quoteIdentifier(col)}`,
      )
      .join(" AND ");
    database
      .prepare(
        `INSERT OR REPLACE INTO main.${table} (${cols}) SELECT ${names.map((col) => `changed.${quoteIdentifier(col)}`).join(", ")} FROM p.${table} AS changed WHERE changed.rowid IN (SELECT id FROM p.${changeLog} WHERE tbl = ? GROUP BY id HAVING max(seq) > ? AND max(seq) <= ?) AND NOT EXISTS (SELECT 1 FROM main.${table} AS m WHERE ${same})`,
      )
      .run(name, after, through);
  }
  database.exec("COMMIT");
}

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
      const tables = cacheTables(out, "src");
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

const seedCache = Effect.fn("checkChanged.seedTestCache")(
  function* (shared: string, cache: string) {
    const versions = yield* Effect.try({ try: () => cacheVersions(shared), catch: String });
    for (const version of versions) {
      yield* Effect.try({
        try: () => seedVersion(NodePath.join(shared, version), NodePath.join(cache, version)),
        catch: String,
      }).pipe(
        Effect.catch((error) => Console.warn(`Could not seed test cache ${version}: ${error}`)),
      );
    }
  },
  (effect) =>
    effect.pipe(Effect.catch((error) => Console.warn(`Could not seed test cache: ${error}`))),
);

const hour = 60 * 60 * 1000;
// A branch with another install may come back, so its newest generation outlives a weekend.
const unusedPartitionLimit = 3 * 24 * hour;
// No new run opens a replaced generation. A run marks its partition when it starts and CodeShip
// stops a command after 12 hours, so no running test step loses the partition it publishes to.
const replacedPartitionLimit = 13 * hour;
const generationName = /^(.+)\.(0|[1-9][0-9]*)$/;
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

export const holdPartitionLock = Effect.fnUntraced(function* (partitions: string) {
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

// A full-repo run writes about 2 GiB (868 groups measured 2,050 MiB): each entry lists its group's
// input files. The limit and what a rollover keeps both hold one, else the next run repeats groups
// that just passed. Every run copies the partition before its tests, so it stays near that size.
export const PARTITION_BYTES_LIMIT = 3 * 1024 * 1024 * 1024;
export const rolloverKeptBytes = (limit: number) => Math.floor(limit * 0.75);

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
        const newestByInstall = new Map<string, number>();
        const generations = entries.map((entry) => {
          const match = generationName.exec(entry);
          if (!match) return { entry };
          const owner = match[1]!;
          const generation = Number(match[2]);
          newestByInstall.set(owner, Math.max(generation, newestByInstall.get(owner) ?? 0));
          return { entry, owner, generation };
        });
        const newest = newestByInstall.get(install) ?? 0;
        const previous = NodePath.join(partitions, `${install}.${newest}`);
        const full = cacheBytes(previous) >= limit;
        const name = `${install}.${full ? newest + 1 : newest}`;
        const partition = NodePath.join(partitions, name);
        if (!full) NodeFS.mkdirSync(partition, { recursive: true });
        newestByInstall.set(install, full ? newest + 1 : newest);
        return {
          name,
          partition,
          previous,
          full,
          others: generations.flatMap(({ entry, owner, generation }) => {
            if (entry === name) return [];
            const replaced = owner !== undefined && generation < newestByInstall.get(owner)!;
            return [{ entry, limit: replaced ? replacedPartitionLimit : unusedPartitionLimit }];
          }),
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
      let remainingTarget = rolloverKeptBytes(limit);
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
    for (const { entry, limit: unusedLimit } of others) {
      const other = NodePath.join(partitions, entry);
      yield* Effect.try({
        try: () => {
          const used = NodeFS.statSync(other, { throwIfNoEntry: false })?.mtimeMs ?? now;
          if (now - used > unusedLimit) {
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

// How often a running test step publishes the groups that passed since its last publish. Each
// publish first fingerprints the test inputs again, which takes a second or two.
export const PUBLISH_INTERVAL = "15 seconds";
// A publish while the tests run blocks Node's event loop for as long as SQLite waits on a lock, so
// it waits briefly and leaves a busy database to the next one. The last publish has no next.
const PUBLISH_BUSY_MILLIS = 1000;
const LAST_PUBLISH_BUSY_MILLIS = 60_000;

export interface TestCacheOutcome {
  /** What still differed among the test inputs when the tests ended; any change discards their results. */
  readonly changed: ReadonlyArray<string>;
  /** Why a version's results could not reach the shared cache, so later runs rerun them. */
  readonly publishFailures: ReadonlyArray<string>;
  readonly publishMillis: number;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Seeds `cache` from `shared` unless `replay` is false, then every `PUBLISH_INTERVAL` sends the rows Vite+ committed since
 * the last publish whenever `changes` finds none. A mid-run difference skips only that publish;
 * the final check after tests end alone sets `changed` and decides whether to discard the step.
 */
const publishWhileTestsRun = Effect.fnUntraced(function* <E, R>(
  shared: string,
  cache: string,
  changes: Effect.Effect<ReadonlyArray<string>, E, R>,
  compared: Effect.Effect<ReadonlyArray<string>, never, R>,
  replay: boolean,
) {
  if (replay) yield* seedCache(shared, cache);
  // Per version, the last logged change already in the shared cache.
  const published = new Map<string, number>();
  let changed: ReadonlyArray<string> = [];
  let publishMillis = 0;
  type Failed = (where: string, error: unknown) => void;

  // Each version with changes logged since its last publish, through the last one logged now.
  const dueVersions = (busyMillis: number, failed: Failed) => {
    let versions: Array<string>;
    try {
      versions = cacheVersions(cache);
    } catch (error) {
      failed("test cache", error);
      return [];
    }
    return versions.flatMap((version) => {
      try {
        const through = lastChange(NodePath.join(cache, version), busyMillis);
        return through > (published.get(version) ?? 0) ? [{ version, through }] : [];
      } catch (error) {
        failed(version, error);
        return [];
      }
    });
  };
  const publishDue = (
    due: ReadonlyArray<{ readonly version: string; readonly through: number }>,
    busyMillis: number,
    failed: Failed,
  ) => {
    for (const { version, through } of due) {
      try {
        publishChanges(
          NodePath.join(cache, version),
          NodePath.join(shared, version),
          published.get(version) ?? 0,
          through,
          busyMillis,
        );
        published.set(version, through);
      } catch (error) {
        failed(version, error);
      }
    }
  };

  // Answers what it could not publish. Only the last publish's failures count: whatever an earlier
  // one left is due again in the next. The last waits longer on a busy database, and compares the
  // inputs even with nothing to publish, since its answer is the outcome. Its time counts the input
  // check, which runs while the tests do only so that the publish may.
  const publish = Effect.fnUntraced(
    function* (last: boolean) {
      const busyMillis = last ? LAST_PUBLISH_BUSY_MILLIS : PUBLISH_BUSY_MILLIS;
      const failures: Array<string> = [];
      const failed: Failed = (where, error) => failures.push(`${where}: ${errorText(error)}`);
      const due = dueVersions(busyMillis, failed);
      if (last || due.length > 0) {
        // A check that fails partway leaves the rows for the next publish, which checks again.
        const found = last ? Option.some(yield* compared) : yield* Effect.option(changes);
        if (Option.isNone(found)) return failures;
        if (found.value.length > 0) {
          if (last) changed = found.value;
          return [];
        }
      }
      publishDue(due, busyMillis, failed);
      return failures;
    },
    Effect.timed,
    Effect.map(([took, failures]) => {
      publishMillis += Duration.toMillis(took);
      return failures;
    }),
  );

  const publisher = yield* Effect.forkScoped(
    Effect.sleep(PUBLISH_INTERVAL).pipe(
      Effect.andThen(() => publish(false)),
      Effect.forever,
    ),
  );
  return Fiber.interrupt(publisher).pipe(
    Effect.andThen(publish(true)),
    Effect.map((publishFailures): TestCacheOutcome => ({
      changed,
      publishFailures,
      publishMillis,
    })),
  );
});

/**
 * Groups that pass while the tests run go to the shared cache whenever `changes`, which names what changed among
 * the inputs, finds nothing. `finish` checks last, decides alone whether the step is discarded, and publishes the
 * rest. With `replay` false the step starts from an empty cache, so its passes replace the shared ones.
 */
export const stageTestCache = Effect.fn("checkChanged.stageTestCache")(function* <E, R>(
  shared: string | undefined,
  cache: string,
  changes: Effect.Effect<ReadonlyArray<string>, E, R>,
  replay = true,
) {
  const compared = changes.pipe(
    Effect.catch((error) =>
      Effect.succeed([`the test inputs, which could not be compared: ${String(error)}`]),
    ),
  );
  const outcome =
    shared === undefined
      ? compared.pipe(
          Effect.map((changed): TestCacheOutcome => ({
            changed,
            publishFailures: [],
            publishMillis: 0,
          })),
        )
      : yield* publishWhileTestsRun(shared, cache, changes, compared, replay);
  const finished = yield* Effect.cached(Effect.uninterruptible(outcome));
  let answered = false;
  // A step that timed out or failed never reads the outcome, so its failed publishes go to stderr.
  yield* Effect.addFinalizer(() =>
    finished.pipe(
      Effect.flatMap(({ publishFailures }) =>
        answered || publishFailures.length === 0
          ? Effect.void
          : Console.warn(
              `Could not share test results with later runs, which rerun these groups: ${publishFailures.join("; ")}`,
            ),
      ),
    ),
  );
  return {
    finish: finished.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          answered = true;
        }),
      ),
    ),
  };
});
