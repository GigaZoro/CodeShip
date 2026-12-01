// @effect-diagnostics nodeBuiltinImport:off - the previous release is read from git tags.
import * as NodeChildProcess from "node:child_process";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-history.cjs";
import { codeShipMigrationManifest, migrationManifest, runMigrations } from "./Migrations.ts";
import { reconciledCodeShipMigrationHistory } from "./reconcileCodeShipMigrationLedger.ts";
import retiredSchemaJson from "./retiredSchema.json" with { type: "json" };

// Rolling back an update starts the previous release on the database the new one migrated, so a
// release may only add to the schema the previous release reads (expand, then contract).

interface Column {
  readonly type: string;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly hidden: boolean;
}
interface Table {
  readonly columns: ReadonlyMap<string, Column>;
  readonly primaryKey: ReadonlyArray<string>;
  /** Unique indexes and constraints by their columns, which the previous release's upserts target. */
  readonly uniqueKeys: ReadonlyArray<UniqueKey>;
}
interface UniqueKey {
  readonly columns: ReadonlyArray<string>;
  /** ON CONFLICT must repeat a partial index's WHERE, so partial and full keys differ. */
  readonly partial: boolean;
}
type DatabaseSchema = ReadonlyMap<string, Table>;

const RetiredSchema = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    column: Schema.optional(Schema.String),
    reason: Schema.String,
  }),
);
type Retired = typeof RetiredSchema.Type;
const decodeRetired = Schema.decodeUnknownSync(RetiredSchema);

const readSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly object: string;
    readonly column: string;
    readonly type: string;
    readonly required: number;
    readonly defaultValue: string | null;
    readonly hidden: number;
    readonly pk: number;
  }>`
    SELECT m.name AS object, c.name AS column, c.type AS type, c."notnull" AS required,
      c.dflt_value AS defaultValue, c.hidden AS hidden, c.pk AS pk
    FROM sqlite_master AS m JOIN pragma_table_xinfo(m.name) AS c
    WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%'
    ORDER BY m.name, c.cid
  `;
  const keyColumns = yield* sql<{
    readonly object: string;
    readonly key: string;
    readonly partial: number;
    readonly column: string | null;
  }>`
    SELECT m.name AS object, il.name AS key, il.partial AS partial, ii.name AS column
    FROM sqlite_master AS m JOIN pragma_index_list(m.name) AS il
      JOIN pragma_index_info(il.name) AS ii
    WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND il."unique" = 1 AND il.origin <> 'pk'
    ORDER BY m.name, il.name, ii.seqno
  `;
  const schema = new Map<
    string,
    {
      columns: Map<string, Column>;
      primaryKey: Array<[number, string]>;
      keys: Map<string, { columns: Array<string>; partial: boolean }>;
    }
  >();
  const tableOf = (name: string) => {
    let table = schema.get(name);
    if (table === undefined) {
      table = { columns: new Map(), primaryKey: [], keys: new Map() };
      schema.set(name, table);
    }
    return table;
  };
  for (const row of rows) {
    const table = tableOf(row.object);
    table.columns.set(row.column, {
      type: row.type.toUpperCase(),
      notNull: row.required !== 0,
      hasDefault: row.defaultValue !== null,
      hidden: row.hidden !== 0,
    });
    if (row.pk > 0) table.primaryKey.push([row.pk, row.column]);
  }
  for (const row of keyColumns) {
    const keys = tableOf(row.object).keys;
    const key = keys.get(row.key) ?? { columns: [], partial: row.partial !== 0 };
    key.columns.push(row.column ?? "<expression>");
    keys.set(row.key, key);
  }
  return new Map(
    [...schema].map(([name, table]) => [
      name,
      {
        columns: table.columns,
        primaryKey: table.primaryKey.toSorted(([a], [b]) => a - b).map(([, column]) => column),
        uniqueKeys: [...table.keys.values()],
      },
    ]),
  ) as DatabaseSchema;
});

const describeKey = ({ columns, partial }: UniqueKey) =>
  `(${columns.join(", ")})${partial ? " partial" : ""}`;

/** What the previous release reads or writes that the current schema no longer provides. */
function contractViolations(
  previous: DatabaseSchema,
  current: DatabaseSchema,
  retired: Retired,
): ReadonlyArray<string> {
  const isRetired = (table: string, column?: string) =>
    retired.some(
      (entry) => entry.table === table && (entry.column === undefined || entry.column === column),
    );
  const violations: Array<string> = [];
  for (const [table, before] of previous) {
    if (isRetired(table)) continue;
    const now = current.get(table);
    if (now === undefined) {
      violations.push(`${table}: dropped or renamed`);
      continue;
    }
    for (const [name, was] of before.columns) {
      if (isRetired(table, name)) continue;
      const is = now.columns.get(name);
      if (is === undefined) violations.push(`${table}.${name}: dropped or renamed`);
      else if (is.type !== was.type)
        violations.push(`${table}.${name}: type changed from ${was.type} to ${is.type}`);
      else if (is.notNull && !was.notNull) violations.push(`${table}.${name}: became NOT NULL`);
      else if (is.hidden && !was.hidden) violations.push(`${table}.${name}: became generated`);
    }
    for (const [name, column] of now.columns) {
      if (!before.columns.has(name) && column.notNull && !column.hasDefault && !column.hidden) {
        violations.push(`${table}.${name}: added NOT NULL without a default`);
      }
    }
    const wasKey = describeKey({ columns: before.primaryKey, partial: false });
    const isKey = describeKey({ columns: now.primaryKey, partial: false });
    if (wasKey !== isKey) {
      violations.push(`${table}: primary key changed from ${wasKey} to ${isKey}`);
    }
    const keysNow = new Set(now.uniqueKeys.map(describeKey));
    for (const key of before.uniqueKeys) {
      if (key.columns.some((column) => isRetired(table, column))) continue;
      if (!keysNow.has(describeKey(key))) {
        violations.push(`${table}: unique key ${describeKey(key)} dropped`);
      }
    }
  }
  return violations;
}

const git = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: import.meta.dirname,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_MAX_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // previousRelease() matches git's English "no tags" message.
    env: { ...process.env, LC_ALL: "C" },
  });

// Fork releases are tagged vYYYY.MMDD.N on main; upstream's v0.x tags never match.
const RELEASE_TAG = "v[0-9][0-9][0-9][0-9].[0-9]*.[0-9]*";
const MANIFEST_ENTRY = /^\s*\[(\d+), "([^"]+)", (CodeShip)?Migration\d+\],?$/gm;

type Manifest = ReadonlyArray<readonly [id: number, name: string]>;

/** The newest release this checkout descends from, or undefined without its tags (a shallow or upstream clone). */
function previousRelease() {
  let tag: string;
  try {
    tag = git(["describe", "--tags", "--abbrev=0", `--match=${RELEASE_TAG}`, "HEAD"]).trim();
  } catch (error) {
    if (/No (names found|tags can describe)/.test(String((error as { stderr?: unknown }).stderr))) {
      return undefined;
    }
    throw error;
  }
  const entries = [...git(["show", `${tag}:./Migrations.ts`]).matchAll(MANIFEST_ENTRY)];
  const ledger = (fork: boolean) =>
    entries
      .filter(([, , , codeShip]) => (codeShip !== undefined) === fork)
      .map(([, id, name]) => ({ id: Number(id), name: name! }));
  const recordedUpstream = ledger(false);
  const recordedFork = ledger(true);
  // An entry the pattern misses would hide that migration's schema, so each ledger's ids must run 1..n.
  if (
    recordedUpstream.length === 0 ||
    [recordedUpstream, recordedFork].some((rows) => rows.some(({ id }, index) => id !== index + 1))
  ) {
    throw new Error(`Could not read every migration id from ${tag}'s Migrations.ts`);
  }
  // Releases before the ledgers split listed fork migrations upstream from id 78; split them the
  // way the migrator reconciles a database those releases wrote.
  const reconciled = reconciledCodeShipMigrationHistory(recordedUpstream, recordedFork);
  if (reconciled.conflicts.length > 0) {
    throw new Error(`${tag}'s fork migrations conflict: ${reconciled.conflicts.join(", ")}`);
  }
  const toManifest = (rows: ReadonlyArray<{ readonly id: number; readonly name: string }>) =>
    rows.map(({ id, name }) => [id, name] as const) satisfies Manifest;
  // Releases from before this check carry no retirement list.
  const retired =
    git(["ls-tree", "--name-only", tag, "--", "retiredSchema.json"]).trim() === ""
      ? []
      : decodeRetired(JSON.parse(git(["show", `${tag}:./retiredSchema.json`])));
  return {
    tag,
    manifest: toManifest(reconciled.upstream),
    codeShipManifest: toManifest(reconciled.fork),
    retired,
  };
}

const release = previousRelease();

describe("migrations keep the previous release's schema readable", () => {
  it("lists only well-formed retirements", () => {
    decodeRetired(retiredSchemaJson);
  });

  it.effect.each([
    { change: "ALTER TABLE runs DROP COLUMN note", violations: ["runs.note: dropped or renamed"] },
    {
      change: "ALTER TABLE runs RENAME COLUMN note TO notes",
      violations: ["runs.note: dropped or renamed"],
    },
    { change: "DROP TABLE runs", violations: ["runs: dropped or renamed"] },
    {
      change: "ALTER TABLE runs ADD COLUMN owner TEXT NOT NULL",
      violations: ["runs.owner: added NOT NULL without a default"],
    },
    {
      change: `CREATE TABLE runs_next (id TEXT PRIMARY KEY, status INTEGER NOT NULL, note TEXT NOT NULL);
        DROP TABLE runs; ALTER TABLE runs_next RENAME TO runs`,
      violations: ["runs.status: type changed from TEXT to INTEGER", "runs.note: became NOT NULL"],
    },
    { change: "ALTER TABLE runs ADD COLUMN owner TEXT", violations: [] },
    { change: "ALTER TABLE runs ADD COLUMN owner TEXT NOT NULL DEFAULT ''", violations: [] },
    { change: "CREATE TABLE owners (id TEXT PRIMARY KEY)", violations: [] },
    {
      change: "ALTER TABLE runs DROP COLUMN note",
      retired: [{ table: "runs", column: "note", reason: "fixture" }],
      violations: [],
    },
    {
      change: "DROP TABLE runs",
      retired: [{ table: "runs", reason: "fixture" }],
      violations: [],
    },
    {
      change: `CREATE TABLE runs_next (id TEXT, status TEXT NOT NULL, note TEXT, PRIMARY KEY (id, status));
        DROP TABLE runs; ALTER TABLE runs_next RENAME TO runs`,
      violations: ["runs: primary key changed from (id) to (id, status)"],
    },
    {
      change: `CREATE TABLE runs_next (id TEXT PRIMARY KEY, status TEXT NOT NULL,
          note TEXT GENERATED ALWAYS AS (status) VIRTUAL);
        DROP TABLE runs; ALTER TABLE runs_next RENAME TO runs`,
      violations: ["runs.note: became generated"],
    },
    {
      unique: true,
      change: "DROP INDEX runs_status",
      violations: ["runs: unique key (status) dropped"],
    },
    {
      unique: true,
      change:
        "DROP INDEX runs_status; CREATE UNIQUE INDEX runs_status ON runs (status) WHERE note IS NULL",
      violations: ["runs: unique key (status) dropped"],
    },
    {
      unique: true,
      change: "DROP INDEX runs_status; CREATE UNIQUE INDEX runs_by_status ON runs (status)",
      violations: [],
    },
  ])("$change -> $violations", ({ change, unique = false, retired = [], violations }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, note TEXT)`;
      if (unique) yield* sql`CREATE UNIQUE INDEX runs_status ON runs (status)`;
      const previous = yield* readSchema;
      for (const statement of change.split(";")) yield* sql.unsafe(statement);
      assert.deepStrictEqual(contractViolations(previous, yield* readSchema, retired), violations);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.skipIf(release === undefined)(
    `HEAD's migrations keep ${release?.tag ?? "the previous release"}'s schema readable`,
    () =>
      Effect.gen(function* () {
        const { manifest, codeShipManifest, retired } = release!;
        const releasedHead = (released: Manifest) => Math.max(0, ...released.map(([id]) => id));
        const upstreamHead = releasedHead(manifest);
        const codeShipHead = releasedHead(codeShipManifest);
        // The upstream migrator skips every id up to the highest recorded one, so a released id
        // must never change and no new upstream migration may take an id at or below the head.
        assert.deepStrictEqual(
          migrationManifest.filter(([id]) => id <= upstreamHead),
          manifest,
          "Released migrations must keep their ids and names, and new ones go above them.",
        );
        // The fork ledger runs every id it has not recorded, so a new fork migration may take an
        // id the release left free, but a released fork id must keep its name.
        assert.includeDeepMembers(
          codeShipMigrationManifest,
          codeShipManifest,
          "Released CodeShip migrations must keep their ids and names.",
        );
        yield* runMigrations({
          toMigrationInclusive: upstreamHead,
          toCodeShipMigrationInclusive: codeShipHead,
        });
        const previous = yield* readSchema;
        yield* runMigrations();
        assert.deepStrictEqual(
          contractViolations(previous, yield* readSchema, retired),
          [],
          "The previous release still reads these. Expand, then contract: stop reading an object, list it in retiredSchema.json, and drop it only after a release has shipped with that entry.",
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
