import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const BROKEN = "{broken";

it.effect("keeps a malformed thread payload writable under the live worktree index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('broken','project','example','custom','full-access','default','today','today',${BROKEN})`;

    assert.deepStrictEqual(
      yield* sql`SELECT payload_json FROM orchestration_v2_projection_threads`,
      [{ payload_json: BROKEN }],
    );
    const [index] = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads_live_worktree_idx'`;
    assert.include(index?.sql, "json_valid(payload_json)");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("migrates a database that already holds a malformed thread payload", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 62 });
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('broken','project','example','custom','full-access','default','today','today',${BROKEN})`;

    yield* runMigrations();

    const [index] = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads_live_worktree_idx'`;
    assert.include(index?.sql, "json_valid(payload_json)");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rebuilds the unguarded index that migration 63 once created", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 63 });
    // The form 63 created before it built the guarded index directly.
    yield* sql`DROP INDEX orchestration_v2_projection_threads_live_worktree_idx`;
    yield* sql`
      CREATE INDEX orchestration_v2_projection_threads_live_worktree_idx
      ON orchestration_v2_projection_threads(json_extract(payload_json, '$.worktreePath'))
      WHERE deleted_at IS NULL
        AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
        AND json_extract(payload_json, '$.archivedAt') IS NULL
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
    `;

    yield* runMigrations();

    const [index] = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads_live_worktree_idx'`;
    assert.include(index?.sql, "json_valid(payload_json)");
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('broken','project','example','custom','full-access','default','today','today',${BROKEN})`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
