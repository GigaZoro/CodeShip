// @effect-diagnostics nodeBuiltinImport:off - reads and prunes Vite+'s versioned SQLite caches.
// Reads which passes the check caches hold, and removes those an uncached run contradicted.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EDITED_TEST, isTestFile, TEST_GROUP_RUNNER } from "./cached-tests.ts";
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

/** Reads the fields a key is made of: little-endian numbers, and texts behind their length. */
function keyFields(key: Uint8Array) {
  const bytes = Buffer.from(key.buffer, key.byteOffset, key.byteLength);
  let at = 0;
  const take = (length: number) => {
    if (at + length > bytes.length) throw new Error("the key ends early");
    at += length;
    return bytes.subarray(at - length, at);
  };
  const size = () => Number(take(8).readBigUInt64LE());
  const text = () => take(size()).toString("utf8");
  const end = () => {
    if (at < bytes.length) throw new Error("the key goes on");
  };
  return { kind: () => take(4).readUInt32LE(), size, text, end };
}

/** The directory and arguments of the command a cache entry's key starts with. Its environment follows. */
function keyCommand(key: Uint8Array) {
  const { kind, size, text } = keyFields(key);
  const cwd = text();
  // Whether the program is a name or a path.
  kind();
  text();
  return { cwd, args: Array.from({ length: size() }, text) };
}

/** The task a fingerprint's key names, by its package's directory, empty for a root task. */
function keyTask(key: Uint8Array) {
  const { kind, size, text, end } = keyFields(key);
  if (kind() !== 0) throw new Error("the key names no task");
  const task = text();
  size();
  size();
  // Arguments added to the task's own.
  Array.from({ length: size() }, text);
  const directory = text();
  end();
  return { task, directory };
}

/** What `read` finds in `key`, or undefined where Vite+ wrote one this module does not know. */
function decoded<A>(read: (key: Uint8Array) => A, key: unknown) {
  if (!(key instanceof Uint8Array)) return undefined;
  try {
    return read(key);
  } catch {
    return undefined;
  }
}

/**
 * The test files of the group a key's command runs, in their order. What the group printed cannot tell them: a
 * worker that was replaced prints its files apart from the others.
 */
function keyGroup(key: Uint8Array) {
  const { cwd, args } = keyCommand(key);
  const runner = args.findIndex((arg) => NodePath.posix.basename(arg) === TEST_GROUP_RUNNER);
  const end = args.indexOf("--");
  if (runner === -1 || end === -1) return undefined;
  const files = args
    .slice(runner + 1, end)
    .filter((arg) => !arg.startsWith("--"))
    .map((arg) => (arg.startsWith(EDITED_TEST) ? arg.slice(EDITED_TEST.length) : arg))
    .map((file) => NodePath.posix.join(cwd, file));
  return files.length > 0 && files.every(isTestFile) ? files : undefined;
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

/** Every group of test files with a pass in `cache`, and how many passes name none. */
export function recordedGroups(cache: string) {
  const groups = new Map<string, ReadonlyArray<string>>();
  let unreadable = 0;
  for (const name of cacheVersions(cache)) {
    const version = NodePath.join(cache, name);
    using database = openCache(version, { readOnly: true });
    if (!holdsRecords(database, version)) continue;
    for (const { key } of database.prepare("SELECT key FROM cache_entries").iterate()) {
      const files = decoded(keyGroup, key);
      if (files === undefined) unreadable += 1;
      else groups.set(files.join("\0"), files);
    }
  }
  return { groups: [...groups.values()], unreadable };
}

/** A cache entry's key, and that of the fingerprint that names its task, which only the latest entry has. */
interface RecordKeys {
  readonly entry: unknown;
  readonly fingerprint: unknown;
}

/** Removes the passes `wrong` picks, or all, from every version of `cache`, and answers what failed. */
function pruneCache(cache: string, wrong: ((keys: RecordKeys) => boolean) | "all") {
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
      if (wrong === "all") {
        database.exec("DELETE FROM cache_entries; DELETE FROM task_fingerprints");
      } else {
        const keys = database
          .prepare(
            "SELECT c.key AS entry, f.key AS fingerprint FROM cache_entries c LEFT JOIN task_fingerprints f ON f.value = c.key",
          )
          .all();
        const remove = database.prepare("DELETE FROM cache_entries WHERE key = ?");
        for (const { entry, fingerprint } of keys) {
          if (entry !== undefined && wrong({ entry, fingerprint })) remove.run(entry);
        }
        // A task's fingerprint without its pass would still explain a miss by it.
        database.exec(
          "DELETE FROM task_fingerprints WHERE value NOT IN (SELECT key FROM cache_entries)",
        );
      }
      database.exec("COMMIT");
    } catch (error) {
      failures.push(`${version}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

/**
 * Removes every pass that ran one of `files`, or every pass, from each install's shared cache, and answers what it
 * could not remove. The lock keeps a rollover from copying a pass while it is removed.
 */
const wipeTestRecords = Effect.fn("cacheAudit.wipeTestRecords")(
  function* (partitions: string, files: ReadonlyArray<string> | "all") {
    if (files.length === 0 || !NodeFS.existsSync(partitions)) return [];
    yield* holdPartitionLock(partitions);
    return yield* Effect.try({
      try: () =>
        NodeFS.readdirSync(partitions).flatMap((partition) =>
          pruneCache(
            NodePath.join(partitions, partition),
            files === "all"
              ? "all"
              : ({ entry }) =>
                  // A pass that names no group could be of any test.
                  decoded(keyGroup, entry)?.some((file) => files.includes(file)) ?? true,
          ),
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

/** Removes every pass of these tasks (`<package>#<task>` or a root task), or every pass, from each checkout's cache. */
function wipeTaskRecords(checkouts: ReadonlyArray<string>, checks: ReadonlyArray<string> | "all") {
  if (checks.length === 0) return [];
  const tasks =
    checks === "all"
      ? []
      : checks.map((check) => {
          const [directory, task] = check.includes("#") ? check.split("#") : ["", check];
          return { directory, task };
        });
  const wrong = ({ entry, fingerprint }: RecordKeys) => {
    // An earlier pass of a task has no fingerprint left, and only its directory tells whose it can be.
    const named = decoded(keyTask, fingerprint);
    const directory = named?.directory ?? decoded(keyCommand, entry)?.cwd;
    return (
      directory === undefined ||
      tasks.some(
        (task) => task.directory === directory && (named === undefined || task.task === named.task),
      )
    );
  };
  return checkouts.flatMap((checkout) =>
    pruneCache(NodePath.join(checkout, CHECKOUT_CACHE), checks === "all" ? "all" : wrong),
  );
}

/**
 * Removes every pass of these checks, or every pass, from each cache a run in this clone replays, and answers what
 * it could not.
 */
export const wipeRecords = Effect.fn("cacheAudit.wipeRecords")(function* (
  directory: string,
  checkouts: ReadonlyArray<string>,
  checks: ReadonlyArray<string> | "all",
) {
  const files = checks === "all" ? checks : checks.filter(isTestFile);
  const tasks = checks === "all" ? checks : checks.filter((check) => !isTestFile(check));
  return [
    ...(yield* wipeTestRecords(NodePath.join(directory, "tests"), files)),
    ...wipeTaskRecords(checkouts, tasks),
  ];
});
