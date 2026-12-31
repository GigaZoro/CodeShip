// @effect-diagnostics nodeBuiltinImport:off - writes a cache as Vite+ does, for the tests that read or prune one.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

/** Adds passes to `<cache>/<version>/cache.db`, each under the fingerprint of the task it names, and answers the file. */
export const createViteCacheDb = (
  cache: string,
  version: string,
  entries: ReadonlyArray<{
    readonly task?: string;
    readonly key: string;
    readonly value: Buffer | string;
  }>,
) => {
  const dir = NodePath.join(cache, version);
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

export const readViteCacheDb = (file: string) => {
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
