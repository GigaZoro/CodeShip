import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";

const DEFAULT_REQUESTED_AT = "2026-01-01T00:00:00.000Z";
const DEFAULT_COMPLETED_AT = "2026-01-01T00:01:00.000Z";
const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/**
 * A server database with every migration applied, written to `dbPath`, and rows for it. Release
 * preflight refuses a reduced schema, so its fixtures need production's tables and indexes.
 */
export const makeReleaseDatabase = Effect.fn("test.makeReleaseDatabase")(function* (
  dbPath: string,
) {
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`VACUUM INTO ${dbPath}`;
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (database) => Effect.sync(() => database.close()),
  );
  return { db, ...releaseDatabaseRows(db) };
});

export type ReleaseDatabase = Effect.Success<ReturnType<typeof makeReleaseDatabase>>;

export const releaseDatabaseRows = (db: NodeSqlite.DatabaseSync) => ({
  project: (projectId: string, workspaceRoot: string, deletedAt: string | null = null) =>
    db
      .prepare(
        `INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, '[]', ?, ?, ?)`,
      )
      .run(
        projectId,
        projectId,
        workspaceRoot,
        DEFAULT_REQUESTED_AT,
        DEFAULT_REQUESTED_AT,
        deletedAt,
      ),
  thread: (input: {
    readonly threadId: string;
    readonly projectId: string;
    readonly payload: Record<string, unknown>;
    readonly deletedAt?: string | null;
  }) =>
    db
      .prepare(
        `INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, deleted_at, payload_json)
         VALUES (?, ?, ?, 'codex', 'full-access', 'default', ?, ?, ?, ?)`,
      )
      .run(
        input.threadId,
        input.projectId,
        input.threadId,
        DEFAULT_REQUESTED_AT,
        DEFAULT_REQUESTED_AT,
        input.deletedAt ?? null,
        JSON.stringify(input.payload),
      ),
  /** Terminal runs default to a recorded completion time, as the projector writes them. */
  run: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly status: string;
    readonly ordinal?: number;
    readonly requestedAt?: string;
    readonly completedAt?: string | null;
    readonly payload?: Record<string, unknown>;
  }) =>
    db
      .prepare(
        `INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
         VALUES (?, ?, ?, 'codex', ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.threadId,
        input.ordinal ?? 1,
        input.status,
        input.requestedAt ?? DEFAULT_REQUESTED_AT,
        input.completedAt !== undefined
          ? input.completedAt
          : TERMINAL_STATUSES.has(input.status)
            ? DEFAULT_COMPLETED_AT
            : null,
        JSON.stringify(input.payload ?? {}),
      ),
  message: (input: {
    readonly messageId: string;
    readonly threadId: string;
    readonly role: string;
    readonly payload: Record<string, unknown>;
  }) =>
    db
      .prepare(
        `INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.threadId,
        input.role,
        DEFAULT_REQUESTED_AT,
        DEFAULT_REQUESTED_AT,
        JSON.stringify(input.payload),
      ),
  turnItem: (input: {
    readonly turnItemId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly type: string;
    readonly status: string;
  }) =>
    db
      .prepare(
        `INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES (?, ?, ?, 1, ?, ?, ?, '{}')`,
      )
      .run(
        input.turnItemId,
        input.threadId,
        input.runId,
        input.type,
        input.status,
        DEFAULT_REQUESTED_AT,
      ),
  subagent: (input: {
    readonly subagentId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly childThreadId: string;
    readonly origin: string;
    readonly status: string;
    readonly completedAt: string | null;
    readonly updatedAt: string;
  }) =>
    db
      .prepare(
        `INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
           status, completed_at, updated_at, payload_json)
         VALUES (?, ?, ?, 'root', 'codex', ?, ?, ?, ?, ?, '{}')`,
      )
      .run(
        input.subagentId,
        input.threadId,
        input.runId,
        input.childThreadId,
        input.origin,
        input.status,
        input.completedAt,
        input.updatedAt,
      ),
  /** The three cleanup effects a finished thread deletion leaves, all succeeded. */
  finishedDeletionCleanup: (threadId: string) => {
    for (const effectType of ["scheduled-tasks.cleanup", "terminal.cleanup", "preview.cleanup"])
      db.prepare(
        `INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, '{}', 'succeeded', ?, ?, ?)`,
      ).run(
        `${threadId}-${effectType}`,
        `${threadId}-delete`,
        threadId,
        effectType,
        DEFAULT_REQUESTED_AT,
        DEFAULT_REQUESTED_AT,
        DEFAULT_REQUESTED_AT,
      );
  },
});
