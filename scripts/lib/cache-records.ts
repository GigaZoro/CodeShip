// @effect-diagnostics nodeBuiltinImport:off - reads and prunes Vite+'s versioned SQLite caches.
// Reads which passes the check caches hold, and removes those an uncached run contradicted.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isTestFile, TEST_FILES_MARKER } from "./cached-tests.ts";
import {
  cacheVersions,
  databaseName,
  holdPartitionLock,
  seedVersion,
} from "./staged-test-cache.ts";

// A run may be publishing to the cache a contradicted pass is removed from.
const WIPE_BUSY_MILLIS = 60_000;

/** Where `vp` keeps a checkout's own task cache, which holds its type check, knip and license passes. */
export const CHECKOUT_CACHE = "node_modules/.vite/task-cache";

/** The checkouts `git worktree list --porcelain -z` names, each of which can hold a cache of its own. */
export const listedCheckouts = (listing: string) =>
  listing
    .split("\0")
    .flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []));

/** Copies every record, or fails: a comparison that misses some would vouch for passes it never saw. */
export const copyCache = (source: string, destination: string) =>
  Effect.try({
    try: () => {
      for (const version of cacheVersions(source)) {
        seedVersion(NodePath.join(source, version), NodePath.join(destination, version));
      }
    },
    catch: (cause) => `${source} could not be copied: ${String(cause)}`,
  });

const decodePlan = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plan: Schema.Record(
        Schema.String,
        Schema.Struct({
          steps: Schema.Array(
            Schema.Struct({
              cache: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
            }),
          ),
        }),
      ),
    }),
  ),
);

/** The tasks a `vp run --dry-run --json` plan would answer from the cache without running any of their steps. */
export const replayedChecks = Effect.fn("cacheAudit.replayedChecks")(function* (output: string) {
  const json = output.split(/\r?\n/).find((line) => line.startsWith("{"));
  if (json === undefined)
    return yield* Effect.fail(`vp printed no run plan: ${output.slice(-2000)}`);
  const { plan } = yield* decodePlan(json).pipe(
    Effect.mapError((error) => `vp's run plan has another shape: ${error.message}`),
  );
  return Object.entries(plan)
    .filter(
      ([, { steps }]) => steps.length > 0 && steps.every(({ cache }) => cache?.status === "hit"),
    )
    .map(([check]) => check);
});

/** The test files of each pass `value` prints, in the order their group ran them. */
function markedGroups(value: Buffer) {
  const groups: Array<ReadonlyArray<string>> = [];
  for (
    let at = value.indexOf(TEST_FILES_MARKER);
    at !== -1;
    at = value.indexOf(TEST_FILES_MARKER, at + 1)
  ) {
    const start = at + TEST_FILES_MARKER.length;
    const end = value.indexOf("}", start);
    if (end === -1) break;
    let files: unknown;
    try {
      files = JSON.parse(value.toString("utf8", start, end + 1));
    } catch {
      // A test can print the marker without a group behind it.
      continue;
    }
    if (typeof files === "object" && files !== null && Object.keys(files).length > 0) {
      groups.push(Object.keys(files));
    }
  }
  return groups;
}

const openCache = (version: string, options: NodeSqlite.DatabaseSyncOptions = {}) => {
  const database = new NodeSqlite.DatabaseSync(NodePath.join(version, databaseName), options);
  database.exec(`PRAGMA busy_timeout = ${WIPE_BUSY_MILLIS}`);
  return database;
};

/** Whether the cache holds records at all. One whose tables this module does not know throws. */
function holdsRecords(database: NodeSqlite.DatabaseSync, version: string) {
  const tables = database
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
    .all()
    .map(({ name }) => name);
  if (tables.length === 0) return false;
  for (const table of ["cache_entries", "task_fingerprints"]) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all();
    if (!["key", "value"].every((name) => columns.some((column) => column.name === name))) {
      throw new Error(`${version} keeps its passes in a way this audit does not know`);
    }
  }
  return true;
}

/** Every group of test files with a pass in `cache`, and how many records name none. */
export function recordedGroups(cache: string) {
  const groups = new Map<string, ReadonlyArray<string>>();
  let unreadable = 0;
  for (const name of cacheVersions(cache)) {
    const version = NodePath.join(cache, name);
    using database = openCache(version, { readOnly: true });
    if (!holdsRecords(database, version)) continue;
    for (const { value } of database.prepare("SELECT value FROM cache_entries").iterate()) {
      const marked =
        value instanceof Uint8Array
          ? markedGroups(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
          : [];
      if (marked.length === 0) unreadable += 1;
      for (const files of marked) groups.set(files.join("\0"), files);
    }
  }
  return { groups: [...groups.values()], unreadable };
}

/** Runs `remove` in one transaction on every version of `cache`, and answers what failed. */
function pruneCache(cache: string, remove: (database: NodeSqlite.DatabaseSync) => void) {
  const failures: Array<string> = [];
  let versions: ReadonlyArray<string>;
  try {
    versions = cacheVersions(cache);
  } catch (error) {
    return [`${cache}: ${String(error)}`];
  }
  for (const name of versions) {
    const version = NodePath.join(cache, name);
    try {
      using database = openCache(version);
      if (!holdsRecords(database, version)) continue;
      database.exec("BEGIN IMMEDIATE");
      remove(database);
      // A task's fingerprint without its pass would still explain a miss by it.
      database.exec(
        "DELETE FROM task_fingerprints WHERE value NOT IN (SELECT key FROM cache_entries)",
      );
      database.exec("COMMIT");
    } catch (error) {
      failures.push(`${version}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

/**
 * Removes every pass that ran one of `files` from every install's shared cache, and answers what it
 * could not remove. The lock keeps a rollover from copying a pass while it is removed.
 */
const wipeTestRecords = Effect.fn("cacheAudit.wipeTestRecords")(
  function* (partitions: string, files: ReadonlyArray<string>) {
    if (files.length === 0 || !NodeFS.existsSync(partitions)) return [];
    yield* holdPartitionLock(partitions);
    return yield* Effect.try({
      try: () =>
        NodeFS.readdirSync(partitions).flatMap((partition) =>
          pruneCache(NodePath.join(partitions, partition), (database) => {
            const named = database.prepare(
              "DELETE FROM cache_entries WHERE instr(value, CAST(? AS BLOB)) > 0",
            );
            for (const file of files) named.run(`${JSON.stringify(file)}:"`);
          }),
        ),
      catch: String,
    });
  },
  (effect, partitions) =>
    effect.pipe(
      Effect.scoped,
      Effect.catch((error) => Effect.succeed([`${partitions}: ${error}`])),
    ),
);

/** Removes every pass of these tasks (`<package>#<task>` or a root task) from each checkout's own cache. */
const wipeTaskRecords = (checkouts: ReadonlyArray<string>, tasks: ReadonlyArray<string>) =>
  tasks.length === 0
    ? []
    : checkouts.flatMap((checkout) =>
        pruneCache(NodePath.join(checkout, CHECKOUT_CACHE), (database) => {
          for (const task of tasks) {
            const parts = task.split("#");
            database
              .prepare(
                `DELETE FROM cache_entries WHERE key IN (SELECT value FROM task_fingerprints WHERE ${parts
                  .map(() => "instr(key, CAST(? AS BLOB)) > 0")
                  .join(" AND ")})`,
              )
              .run(...parts);
          }
          // A pass no fingerprint names could be any task's.
          database.exec(
            "DELETE FROM cache_entries WHERE key NOT IN (SELECT value FROM task_fingerprints)",
          );
        }),
      );

/** Removes every pass of these checks from every cache a run in this clone replays, and answers what it could not. */
export const wipeRecords = Effect.fn("cacheAudit.wipeRecords")(function* (
  directory: string,
  checkouts: ReadonlyArray<string>,
  checks: ReadonlyArray<string>,
) {
  const files = checks.filter(isTestFile);
  return [
    ...(yield* wipeTestRecords(NodePath.join(directory, "tests"), files)),
    ...wipeTaskRecords(
      checkouts,
      checks.filter((check) => !isTestFile(check)),
    ),
  ];
});
