// @effect-diagnostics nodeBuiltinImport:off - the previous release is read from git tags.
import * as NodeChildProcess from "node:child_process";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { GIT_OUTPUT_MAX_BYTES } from "../../../../.github/scripts/git-history.cjs";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import retiredSchemaJson from "./retiredSchema.json" with { type: "json" };

// Rolling back an update starts the previous release on the database the new one migrated, so a
// release may only add to the schema the previous release reads (expand, then contract).

interface Column {
  readonly type: string;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly hidden: boolean;
}
type DatabaseSchema = ReadonlyMap<string, ReadonlyMap<string, Column>>;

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
  }>`
    SELECT m.name AS object, c.name AS column, c.type AS type, c."notnull" AS required,
      c.dflt_value AS defaultValue, c.hidden AS hidden
    FROM sqlite_master AS m JOIN pragma_table_xinfo(m.name) AS c
    WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%'
    ORDER BY m.name, c.cid
  `;
  const schema = new Map<string, Map<string, Column>>();
  for (const row of rows) {
    const columns = schema.get(row.object) ?? new Map<string, Column>();
    columns.set(row.column, {
      type: row.type.toUpperCase(),
      notNull: row.required !== 0,
      hasDefault: row.defaultValue !== null,
      hidden: row.hidden !== 0,
    });
    schema.set(row.object, columns);
  }
  return schema as DatabaseSchema;
});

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
  for (const [table, columns] of previous) {
    if (isRetired(table)) continue;
    const now = current.get(table);
    if (now === undefined) {
      violations.push(`${table}: dropped or renamed`);
      continue;
    }
    for (const [name, before] of columns) {
      if (isRetired(table, name)) continue;
      const after = now.get(name);
      if (after === undefined) violations.push(`${table}.${name}: dropped or renamed`);
      else if (after.type !== before.type)
        violations.push(`${table}.${name}: type changed from ${before.type} to ${after.type}`);
      else if (after.notNull && !before.notNull)
        violations.push(`${table}.${name}: became NOT NULL`);
    }
    for (const [name, column] of now) {
      if (!columns.has(name) && column.notNull && !column.hasDefault && !column.hidden) {
        violations.push(`${table}.${name}: added NOT NULL without a default`);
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
  });

// Fork releases are tagged vYYYY.MMDD.N on main; upstream's v0.x tags never match.
const RELEASE_TAG = "v[0-9][0-9][0-9][0-9].[0-9]*.[0-9]*";
const MANIFEST_ENTRY = /^\s*\[(\d+), "([^"]+)", Migration\d+\],?$/gm;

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
  const manifest = [...git(["show", `${tag}:./Migrations.ts`]).matchAll(MANIFEST_ENTRY)].map(
    ([, id, name]) => [Number(id), name] as const,
  );
  if (manifest.length === 0) throw new Error(`Found no migrations in ${tag}'s Migrations.ts`);
  // Releases from before this check carry no retirement list.
  const retired =
    git(["ls-tree", "--name-only", tag, "--", "retiredSchema.json"]).trim() === ""
      ? []
      : decodeRetired(JSON.parse(git(["show", `${tag}:./retiredSchema.json`])));
  return { tag, manifest, retired };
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
  ])("$change -> $violations", ({ change, retired = [], violations }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, note TEXT)`;
      const previous = yield* readSchema;
      for (const statement of change.split(";")) yield* sql.unsafe(statement);
      assert.deepStrictEqual(contractViolations(previous, yield* readSchema, retired), violations);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.skipIf(release === undefined)(
    `HEAD's migrations keep ${release?.tag ?? "the previous release"}'s schema readable`,
    () =>
      Effect.gen(function* () {
        const { manifest, retired } = release!;
        const releasedHead = Math.max(...manifest.map(([id]) => id));
        // The migrator skips every id up to the highest recorded one, so a released id must
        // never change and no new migration may take an id at or below the released head.
        assert.deepStrictEqual(
          migrationManifest.filter(([id]) => id <= releasedHead),
          manifest,
          "Released migrations must keep their ids and names, and new ones go above them.",
        );
        yield* runMigrations({ toMigrationInclusive: releasedHead });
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
