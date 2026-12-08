import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const freshDatabase = NodeSqliteClient.layer({ filename: ":memory:" });

it.effect("074 backfills existing monitoring-fix threads from title or opening message", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 73 });

    const insertThread = (
      id: string,
      title: string,
      createdAt: string,
      deletedAt: string | null = null,
    ) => sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
      )
      VALUES (
        ${id}, 'project:1', ${title}, 'claudeAgent', 'full-access', 'default',
        NULL, ${createdAt}, ${createdAt}, NULL, ${deletedAt}, '{}'
      )
    `;

    // Standard fix chat matched by title.
    yield* insertThread(
      "monitoring-fix:cmd-1",
      "Fix weak point: Slow commands",
      "2026-11-20T10:00:00.000Z",
    );
    // Renamed fix chat matched by its first user message.
    yield* insertThread("monitoring-fix:cmd-2", "Speed up tests", "2026-11-21T10:00:00.000Z");
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
      )
      VALUES (
        'monitoring-fix-message:cmd-2',
        'monitoring-fix:cmd-2',
        NULL,
        NULL,
        'user',
        0,
        '2026-11-21T10:00:01.000Z',
        '2026-11-21T10:00:01.000Z',
        ${JSON.stringify({ text: "Monitoring found a weak point in my chats.\n\nWeak point: Runs failed\n" })}
      )
    `;
    // Deleted fix chat is still backfilled so history shows "chat deleted".
    yield* insertThread(
      "monitoring-fix:cmd-3",
      "Fix weak point: Reopened after settling",
      "2026-11-22T10:00:00.000Z",
      "2026-11-23T00:00:00.000Z",
    );
    // Unrelated thread is ignored.
    yield* insertThread(
      "thread:normal",
      "Fix weak point: Slow commands",
      "2026-11-22T12:00:00.000Z",
    );

    yield* runMigrations();

    const rows = yield* sql<{
      readonly thread_id: string;
      readonly code: string;
      readonly started_at: string;
      readonly scope_json: string | null;
      readonly analyzer_version: number | null;
      readonly dismissed_at: string | null;
      readonly snapshot_hit_chats: number | null;
    }>`
      SELECT thread_id, code, started_at, scope_json, analyzer_version, dismissed_at, snapshot_hit_chats
      FROM monitoring_fix_chats
      ORDER BY started_at ASC
    `;

    assert.deepStrictEqual(rows, [
      {
        thread_id: "monitoring-fix:cmd-1",
        code: "slow_command",
        started_at: "2026-11-20T10:00:00.000Z",
        scope_json: null,
        analyzer_version: null,
        dismissed_at: null,
        snapshot_hit_chats: null,
      },
      {
        thread_id: "monitoring-fix:cmd-2",
        code: "run_failures",
        started_at: "2026-11-21T10:00:00.000Z",
        scope_json: null,
        analyzer_version: null,
        dismissed_at: null,
        snapshot_hit_chats: null,
      },
      {
        thread_id: "monitoring-fix:cmd-3",
        code: "reopened",
        started_at: "2026-11-22T10:00:00.000Z",
        scope_json: null,
        analyzer_version: null,
        dismissed_at: null,
        snapshot_hit_chats: null,
      },
    ]);
  }).pipe(Effect.provide(freshDatabase)),
);
