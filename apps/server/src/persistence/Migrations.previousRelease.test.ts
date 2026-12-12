// @effect-diagnostics nodeBuiltinImport:off - the previous release is read from git tags.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { parseSync } from "vite-plus";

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
    // previousReleaseTag() matches git's English "no tags" message.
    env: { ...process.env, LC_ALL: "C" },
  });

// Fork releases are tagged vYYYY.MMDD.N on main; upstream's v0.x tags never match.
const RELEASE_TAG = "v[0-9][0-9][0-9][0-9].[0-9]*.[0-9]*";

type Manifest = ReadonlyArray<readonly [id: number, name: string]>;

/** The newest release this checkout descends from, or undefined without its tags (a shallow or upstream clone). */
function previousReleaseTag() {
  try {
    return git(["describe", "--tags", "--abbrev=0", `--match=${RELEASE_TAG}`, "HEAD"]).trim();
  } catch (error) {
    if (/No (names found|tags can describe)/.test(String((error as { stderr?: unknown }).stderr))) {
      return undefined;
    }
    throw error;
  }
}

function readManifests(source: string, tag: string) {
  const { program, errors } = parseSync("Migrations.ts", source);
  const invalid = (detail: string) =>
    new Error(`Invalid migrations in ${tag}'s Migrations.ts: ${detail}`);
  if (errors.length > 0) throw invalid(errors[0]!.message);
  // A fork gap is valid. Check every element against its import so even a missing final row fails.
  const imports = new Map<string, string>();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      !/^\.\/(CodeShip)?Migrations\//.test(statement.source.value)
    )
      continue;
    const [binding] = statement.specifiers;
    if (
      binding?.type !== "ImportDefaultSpecifier" ||
      statement.importKind === "type" ||
      imports.has(binding.local.name)
    ) {
      throw invalid(statement.source.value);
    }
    imports.set(binding.local.name, statement.source.value);
  }
  const declarations = program.body.flatMap((statement) =>
    statement.type === "VariableDeclaration" ? statement.declarations : [],
  );
  const ledger = (fork: boolean) => {
    const key = fork ? "codeShipMigrationEntries" : "migrationEntries";
    const matches = declarations.filter(({ id }) => id.type === "Identifier" && id.name === key);
    if (fork && matches.length === 0) return [];
    const init = matches[0]?.init;
    const array = init?.type === "TSAsExpression" ? init.expression : init;
    if (matches.length !== 1 || array?.type !== "ArrayExpression" || array.elements.length === 0) {
      throw invalid(key);
    }
    let previous = 0;
    return array.elements.map((entry, index) => {
      const location = `${key}[${index}]`;
      if (entry?.type !== "ArrayExpression" || entry.elements.length !== 3) throw invalid(location);
      const [id, name, binding] = entry.elements;
      if (
        id?.type !== "Literal" ||
        typeof id.value !== "number" ||
        !Number.isSafeInteger(id.value) ||
        (fork ? id.value <= previous : id.value !== index + 1) ||
        name?.type !== "Literal" ||
        typeof name.value !== "string" ||
        !name.value ||
        binding?.type !== "Identifier"
      )
        throw invalid(location);
      const prefix = fork ? "CodeShip" : "";
      const file = `./${prefix}Migrations/${String(id.value).padStart(3, "0")}_${name.value}.ts`;
      const expected = `${prefix}Migration${String(id.value).padStart(4, "0")}`;
      if (binding.name !== expected || imports.get(binding.name) !== file) {
        throw invalid(`${location} expected ${expected} from ${file}`);
      }
      imports.delete(binding.name);
      previous = id.value;
      return { id: id.value, name: name.value };
    });
  };
  const recordedUpstream = ledger(false);
  const recordedFork = ledger(true);
  if (imports.size > 0) throw invalid(`unregistered imports: ${[...imports.keys()].join(", ")}`);
  // Releases before the ledgers split listed fork migrations upstream from id 78; split them the
  // way the migrator reconciles a database those releases wrote.
  const reconciled = reconciledCodeShipMigrationHistory(recordedUpstream, recordedFork);
  if (reconciled.conflicts.length > 0) {
    throw new Error(`${tag}'s fork migrations conflict: ${reconciled.conflicts.join(", ")}`);
  }
  const toManifest = (rows: ReadonlyArray<{ readonly id: number; readonly name: string }>) =>
    rows.map(({ id, name }) => [id, name] as const) satisfies Manifest;
  return {
    manifest: toManifest(reconciled.upstream),
    codeShipManifest: toManifest(reconciled.fork),
  };
}

const replayRelease = Effect.fn("replayRelease")(function* (upstreamHead: number, fork: Manifest) {
  const sql = yield* SqlClient.SqlClient;
  const forkHead = fork.at(-1)?.[0] ?? 0;
  const released = new Map(fork);
  const later = codeShipMigrationManifest.filter(([id]) => id < forkHead && !released.has(id));
  // Reserve later additions only in this empty test database. Both migrators consult the ledger,
  // so their bodies stay out of the old schema even when the new ID is below the released head.
  if (later.length > 0) {
    yield* Migrator.make({})({
      table: "codeship_migrations",
      loader: Migrator.fromRecord(
        Object.fromEntries(later.map(([id, name]) => [`${id}_${name}`, Effect.void])),
      ),
    });
  }
  const executed = yield* runMigrations({
    toMigrationInclusive: upstreamHead,
    toCodeShipMigrationInclusive: forkHead,
  });
  for (const [id] of later) yield* sql`DELETE FROM codeship_migrations WHERE migration_id = ${id}`;
  assert.deepStrictEqual(executed, [
    ...migrationManifest.filter(([id]) => id <= upstreamHead),
    ...fork,
  ]);
});

const releaseTag = previousReleaseTag();

describe("released migration ledgers", () => {
  it("can reconstruct both current ledgers before they are tagged", () => {
    const source = NodeFS.readFileSync(new URL("./Migrations.ts", import.meta.url), "utf8");
    assert.deepStrictEqual(readManifests(source, "working tree"), {
      manifest: migrationManifest,
      codeShipManifest: codeShipMigrationManifest,
    });
  });

  const upstream = `import Migration0001 from "./Migrations/001_First.ts";
const migrationEntries = [
  [1, "First", Migration0001],
] as const;`;
  const sparse = `${upstream}
import CodeShipMigration0081 from "./CodeShipMigrations/081_ThreadPullRequestLinksIndex.ts";
import CodeShipMigration0083 from "./CodeShipMigrations/083_FailureQueueHoldOwnership.ts";
const codeShipMigrationEntries = [
  [81, "ThreadPullRequestLinksIndex", CodeShipMigration0081],
  [83, "FailureQueueHoldOwnership", CodeShipMigration0083],
] as const;`;
  const contiguous = `${upstream}
import CodeShipMigration0001 from "./CodeShipMigrations/001_One.ts";
import CodeShipMigration0002 from "./CodeShipMigrations/002_Two.ts";
const codeShipMigrationEntries = [
  [1, "One", CodeShipMigration0001],
  [2, "Two", CodeShipMigration0002],
] as const;`;

  it("reads every registered fork ID even when 83 shipped before 82", () => {
    assert.deepStrictEqual(readManifests(sparse, "fixture"), {
      manifest: [[1, "First"]],
      codeShipManifest: [
        [81, "ThreadPullRequestLinksIndex"],
        [83, "FailureQueueHoldOwnership"],
      ],
    });
  });

  it("reads a contiguous fork ledger", () => {
    assert.deepStrictEqual(readManifests(contiguous, "fixture").codeShipManifest, [
      [1, "One"],
      [2, "Two"],
    ]);
  });

  it("reads a contiguous legacy ledger without a separate fork", () => {
    assert.deepStrictEqual(readManifests(upstream, "fixture"), {
      manifest: [[1, "First"]],
      codeShipManifest: [],
    });
  });

  it.each([
    [
      "unreadable final entry",
      contiguous.replace("CodeShipMigration0002]", "CodeShipMigration0002_BAD]"),
    ],
    ["missing registration", contiguous.replace(/  \[2,.*\n/, "")],
    ["duplicate ID", contiguous.replace(/  \[2,.*\n/, "$&$&")],
    ["reordered entries", sparse.replace(/(  \[81,.*)\n(  \[83,.*)/, "$2\n$1")],
    ["upstream gap", upstream.replaceAll("001", "002").replace("[1,", "[2,")],
    ["misbound import", contiguous.replace("002_Two.ts", "002_Other.ts")],
    ["wrong binding", contiguous.replaceAll("CodeShipMigration0002", "CodeShipMigration0003")],
    [
      "extra expression",
      contiguous.replace("CodeShipMigration0002],", "CodeShipMigration0002], other,"),
    ],
  ])("rejects %s", (_, source) => {
    assert.throws(() => readManifests(source, "fixture"), /fixture/);
  });

  it.effect("applies a later gap fill only on upgrade and preserves the existing ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bounds = { toMigrationInclusive: 119, toCodeShipMigrationInclusive: 83 };
      const current = codeShipMigrationManifest.filter(
        ([id]) => id <= bounds.toCodeShipMigrationInclusive,
      );
      const fork = current.filter(([id]) => id !== 80);
      yield* replayRelease(bounds.toMigrationInclusive, fork);
      assert.isFalse(
        (yield* readSchema).get("scheduled_tasks")!.columns.has("backoff_interval_ms"),
      );
      const history = sql<{ readonly id: number; readonly name: string }>`
        SELECT migration_id AS id, name FROM codeship_migrations ORDER BY migration_id
      `.pipe(Effect.map((rows) => rows.map(({ id, name }) => [id, name] as const)));
      assert.deepStrictEqual(yield* history, fork);
      yield* sql`INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
        model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
        created_at, updated_at, last_run_status, run_count
      ) VALUES ('inbox', 'Inbox', 'Keep me', 1, '{}', 'project', '{}', '{}', 'full-access',
        'default', 'user', 'web', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'succeeded', 1)`;
      const upgraded = yield* runMigrations(bounds);
      assert.deepStrictEqual(upgraded, [[80, "ScheduledTaskIntervalBackoff"]]);
      assert.deepStrictEqual(yield* sql`SELECT prompt, backoff_interval_ms FROM scheduled_tasks`, [
        { prompt: "Keep me", backoff_interval_ms: null },
      ]);
      assert.deepStrictEqual(yield* history, current);
      assert.deepStrictEqual(yield* runMigrations(bounds), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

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

  it.effect.skipIf(releaseTag === undefined)(
    `HEAD's migrations keep ${releaseTag ?? "the previous release"}'s schema readable`,
    () =>
      Effect.gen(function* () {
        const tag = releaseTag!;
        const { manifest, codeShipManifest } = readManifests(
          git(["show", `${tag}:./Migrations.ts`]),
          tag,
        );
        // Releases from before this check carry no retirement list.
        const retired =
          git(["ls-tree", "--name-only", tag, "--", "retiredSchema.json"]).trim() === ""
            ? []
            : decodeRetired(JSON.parse(git(["show", `${tag}:./retiredSchema.json`])));
        const upstreamHead = Math.max(0, ...manifest.map(([id]) => id));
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
        yield* replayRelease(upstreamHead, codeShipManifest);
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
