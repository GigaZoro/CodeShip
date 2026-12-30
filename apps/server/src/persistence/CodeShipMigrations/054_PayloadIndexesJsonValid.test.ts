import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const AT = "2026-11-15T00:00:00.000Z";
const BROKEN = "{broken";

layer("054_PayloadIndexesJsonValid", (it) => {
  // A new database runs the unguarded migrations 3, 10 and 13 before this one.
  it.effect("keeps a malformed payload writable in every table the fork indexes by payload", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const readers = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_master
        WHERE type IN ('index', 'trigger')
          AND (sql LIKE '%json_extract%' OR sql LIKE '%->%')
        ORDER BY name
      `;
      // A trigger can read several payloads. A guard for one must not hide a bare -> or ->> on another.
      const guardedArrow = /CASE\s+WHEN\s+json_valid\(([\w.]+)\)\s+THEN\s+\1\s*->>?/gi;
      const unguarded = readers.filter(
        ({ sql }) =>
          (/json_extract/i.test(sql) && !/json_valid/i.test(sql)) ||
          sql.replaceAll(guardedArrow, "").includes("->"),
      );
      assert.deepStrictEqual(
        unguarded.map((row) => row.name),
        [
          // Upstream migrations 107, 84 and 65.
          "orchestration_v2_projection_messages_deferred_command_idx",
          "orchestration_v2_projection_runs_last_executed_idx",
          "orchestration_v2_provider_turns_codex_native_id_idx",
        ],
      );

      // ProjectionStore's settlement query for launchers that still have active launched chats.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT DISTINCT CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END
        FROM orchestration_v2_projection_threads child
        WHERE child.deleted_at IS NULL
          AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END IS NOT NULL
          AND CASE WHEN json_valid(child.payload_json) THEN json_extract(child.payload_json, '$.launchedFrom.threadId') END = 'thread-1'
          AND json_extract(child.payload_json, '$.archivedAt') IS NULL
          AND json_extract(child.payload_json, '$.settledOverride') IS NOT 'settled'
      `;
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_active_launched_from_idx"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        )
        VALUES ('thread-1', 'project-1', 'Broken', 'codex', 'full-access', 'default', ${AT}, ${AT}, ${BROKEN})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES ('item-1', 'thread-1', 'run-1', 1, 'error', 'failed', ${AT}, ${BROKEN})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_thread_id, provider_instance_id, status, payload_json
        )
        VALUES (
          'attempt-1', 'thread-1', 'run-1', 1, 'node-1', 'codex', 'provider-thread-1', 'codex',
          'running', ${BROKEN}
        )
      `;
      // Upstream's codex native-turn index (migration 65) still extracts without json_valid.
      yield* sql`DROP INDEX orchestration_v2_provider_turns_codex_native_id_idx`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
          status, payload_json
        )
        VALUES (
          'provider-turn-1', 'thread-1', 'provider-thread-1', 'node-1', 'attempt-1', 1,
          'running', ${BROKEN}
        )
      `;

      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        UNION ALL SELECT payload_json FROM orchestration_v2_projection_turn_items
        UNION ALL SELECT payload_json FROM orchestration_v2_projection_run_attempts
        UNION ALL SELECT payload_json FROM orchestration_v2_projection_provider_turns
      `;
      assert.deepStrictEqual(
        rows.map((row) => row.payload_json),
        [BROKEN, BROKEN, BROKEN, BROKEN],
      );
    }),
  );
});
