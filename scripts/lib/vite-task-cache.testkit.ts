// @effect-diagnostics nodeBuiltinImport:off - writes a cache as Vite+ does, for the tests that read or prune one.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";

import { TEST_GROUP_RUNNER } from "./cached-tests.ts";

/**
 * Where a fixture workspace of a nested `vp run --cache` goes. Vite+'s fspy tracks no path under /dev, such as Linux's
 * /dev/shm, which the outer test runner may use as its temp folder.
 */
export const tracedTempDir = (): string => {
  const dir = NodeOS.tmpdir();
  if (!isLinuxHost) return dir;
  let resolved = dir;
  try {
    resolved = NodeFS.realpathSync(dir);
  } catch {
    // Keep dir as-is if realpath fails.
  }
  return resolved === "/dev" || resolved.startsWith("/dev/") ? "/tmp" : dir;
};

const size = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const kind = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const text = (value: string) => Buffer.concat([size(Buffer.byteLength(value)), Buffer.from(value)]);
const texts = (values: ReadonlyArray<string>) =>
  Buffer.concat([size(values.length), ...values.map(text)]);

/** An entry's key as Vite+ 1.8 writes it. `env` stands for what follows the command, which tells two passes apart. */
export const commandKey = (
  cwd: string,
  program: string,
  args: ReadonlyArray<string>,
  env = "",
): Buffer => Buffer.concat([text(cwd), kind(0), text(program), texts(args), text(env)]);

/** The key of a test group's pass, whose files are inside the package directory `cwd`. */
export const testGroupKey = (files: ReadonlyArray<string>, cwd = "", env = "") =>
  commandKey(
    cwd,
    "node",
    [
      NodePath.posix.relative(cwd, `scripts/lib/${TEST_GROUP_RUNNER}`),
      "--allow-excluded",
      ...files.map((file) => `./${NodePath.posix.relative(cwd, file)}`),
      "--",
      "--fsModuleCachePath",
      "node_modules/.vitest-cache",
    ],
    env,
  );

/** The key of the fingerprint that names a task's latest pass. `args` were added to the task's own. */
export const taskFingerprint = (task: string, directory = "", args: ReadonlyArray<string> = []) =>
  Buffer.concat([kind(0), text(task), size(0), size(0), texts(args), text(directory)]);

const bytesOf = (value: Buffer | string) =>
  typeof value === "string" ? Buffer.from(value) : value;

/** Adds passes to `<cache>/<version>/cache.db`, each under the fingerprint of the task it names, and answers the file. */
export const createViteCacheDb = (
  cache: string,
  version: string,
  entries: ReadonlyArray<{
    readonly task?: Buffer | string;
    readonly key: Buffer | string;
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
    const key = bytesOf(entry.key);
    insertEntry.run(key, bytesOf(entry.value));
    if (entry.task !== undefined) insertFingerprint.run(bytesOf(entry.task), key);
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

/** What each pass left in the cache printed, in the order they were recorded. */
export const cachedOutputs = (file: string) => {
  using db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  return db
    .prepare("SELECT CAST(value AS TEXT) AS value FROM cache_entries ORDER BY rowid ASC")
    .all()
    .map(({ value }) => String(value));
};
