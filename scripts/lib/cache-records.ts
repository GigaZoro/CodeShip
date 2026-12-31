// @effect-diagnostics nodeBuiltinImport:off - reads Vite+'s versioned SQLite caches.
// Reads which passes the check caches hold, for the comparison with uncached runs.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EDITED_TEST, isTestFile, TEST_GROUP_RUNNER } from "./cached-tests.ts";
import { cacheVersions, databaseName, seedVersion } from "./staged-test-cache.ts";

/**
 * Where a checkout keeps the type check, knip and license passes that check:changed may replay in this epoch of the
 * cache audit. Those of another epoch are in a folder no run opens again, whoever still writes to it.
 */
export const checkoutCache = (checkout: string, epoch: string) =>
  NodePath.join(checkout, "node_modules/.vite/check-changed", epoch);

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

/**
 * Whether a `vp run` printed that it answered a task from the cache. The count of a run with several tasks says "cache
 * hit" also when it had none; anything else that says so counts, since a replayed pass taken for a run is never
 * retired.
 */
export const saysReplayed = (output: string) =>
  NodeUtil.stripVTControlCharacters(output)
    .replaceAll(/\b0\/\d+ cache hit/g, "")
    .includes("cache hit");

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
  return { kind: () => take(4).readUInt32LE(), size, text };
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

/**
 * The test files of the group a key's command runs, in their order, or undefined where Vite+ wrote a key this module
 * does not know. What the group printed cannot tell them: a worker that was replaced prints its files apart from the
 * others.
 */
function keyGroup(key: unknown) {
  if (!(key instanceof Uint8Array)) return undefined;
  let command: ReturnType<typeof keyCommand>;
  try {
    command = keyCommand(key);
  } catch {
    return undefined;
  }
  const { cwd, args } = command;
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
    using database = new NodeSqlite.DatabaseSync(NodePath.join(version, databaseName), {
      readOnly: true,
    });
    if (!holdsRecords(database, version)) continue;
    for (const { key } of database.prepare("SELECT key FROM cache_entries").iterate()) {
      const files = keyGroup(key);
      if (files === undefined) unreadable += 1;
      else groups.set(files.join("\0"), files);
    }
  }
  return { groups: [...groups.values()], unreadable };
}
