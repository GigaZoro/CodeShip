// @effect-diagnostics nodeBuiltinImport:off -- Backfill computes deterministic SHA-256 workspace IDs and resolves canonical parent paths.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { foldedWorkspacePath, resolveWorkspacePath } from "../../workspace/workspaceLease.ts";

export const workspaceIdForPath = (canonicalPath: string) =>
  NodeCrypto.createHash("sha256").update(canonicalPath).digest("hex");

export const WORKTREE_OWNERSHIP_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    canonical_path TEXT NOT NULL UNIQUE,
    folded_path TEXT NOT NULL,
    admin_name TEXT,
    workspace_kind TEXT NOT NULL DEFAULT 'worktree',
    project_id TEXT,
    branch TEXT,
    head_state TEXT,
    last_known_head_sha TEXT,
    state TEXT NOT NULL DEFAULT 'active'
      CHECK (state IN ('active', 'releasing', 'quarantined', 'released')),
    release_stage TEXT
      CHECK (release_stage IS NULL OR release_stage IN (
        'queued', 'releasing', 'reconciling', 'withdrawing', 'released', 'restoring', 'setup'
      )),
    release_epoch TEXT,
    durable_ref TEXT,
    request_json TEXT,
    hold_reason TEXT,
    queued_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS workspaces_folded_path_idx
   ON workspaces(folded_path)`,
  `CREATE INDEX IF NOT EXISTS workspaces_state_idx
   ON workspaces(state)
   WHERE state <> 'active' OR release_stage IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS workspaces_project_id_idx
   ON workspaces(project_id)
   WHERE project_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS worktree_owners (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    project_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, thread_id)
  )`,
  `CREATE INDEX IF NOT EXISTS worktree_owners_thread_id_idx
   ON worktree_owners(thread_id)`,
  `CREATE TABLE IF NOT EXISTS worktree_backups (
    saved_files TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT,
    thread_id TEXT,
    run_id TEXT,
    worktree_path TEXT,
    saved_allocated_bytes INTEGER,
    request_json TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS worktree_ownership_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE VIEW IF NOT EXISTS codeship_worktree_owners_v1 AS
   SELECT
     w.id AS workspace_id,
     w.canonical_path,
     w.folded_path,
     w.admin_name,
     w.workspace_kind,
     w.project_id,
     w.branch,
     w.head_state,
     w.last_known_head_sha,
     w.state,
     w.release_stage,
     w.release_epoch,
     w.durable_ref,
     w.queued_at,
     w.hold_reason,
     o.thread_id,
     o.run_id AS owner_run_id
   FROM workspaces w
   LEFT JOIN worktree_owners o ON o.workspace_id = w.id`,
] as const;

const canonicalizeForBackfill = (cwd: string) =>
  resolveWorkspacePath(NodePath.dirname(cwd)).pipe(
    Effect.timeout("5 seconds"),
    Effect.map((parent) => NodePath.join(parent, NodePath.basename(cwd))),
    Effect.orElseSucceed(() => cwd),
  );

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of WORKTREE_OWNERSHIP_SCHEMA_SQL) {
    yield* sql.unsafe(statement);
  }
  yield* sql`
    INSERT OR IGNORE INTO worktree_ownership_meta (key, value, updated_at)
    VALUES ('schema_version', 'codeship_worktree_owners_v1', current_timestamp)
  `;

  const hasThreadsTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
  `;
  if (hasThreadsTable.length === 0) return;

  const liveThreads = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly worktree_path: string;
    readonly branch: string | null;
    readonly created_at: string;
    readonly updated_at: string;
  }>`
    SELECT
      thread_id,
      project_id,
      json_extract(payload_json, '$.worktreePath') AS worktree_path,
      json_extract(payload_json, '$.branch') AS branch,
      created_at,
      updated_at
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
  `;

  const resolvedThreads = yield* Effect.forEach(
    liveThreads,
    (row) =>
      canonicalizeForBackfill(row.worktree_path).pipe(
        Effect.map((canonicalPath) => ({ ...row, canonicalPath })),
      ),
    { concurrency: 8 },
  );

  for (const row of resolvedThreads) {
    const { canonicalPath } = row;
    const id = workspaceIdForPath(canonicalPath);
    const folded = foldedWorkspacePath(canonicalPath);
    yield* sql`
      INSERT INTO workspaces (
        id, canonical_path, folded_path, workspace_kind, project_id, branch,
        head_state, state, created_at, updated_at
      ) VALUES (
        ${id}, ${canonicalPath}, ${folded}, 'worktree', ${row.project_id}, ${row.branch},
        ${row.branch !== null ? "branch" : "detached"}, 'active', ${row.created_at}, ${row.updated_at}
      )
      ON CONFLICT(canonical_path) DO UPDATE SET
        project_id = COALESCE(excluded.project_id, workspaces.project_id),
        branch = COALESCE(excluded.branch, workspaces.branch),
        updated_at = excluded.updated_at
    `;
    yield* sql`
      INSERT OR IGNORE INTO worktree_owners (
        workspace_id, thread_id, project_id, created_at
      ) VALUES (
        ${id}, ${row.thread_id}, ${row.project_id}, ${row.created_at}
      )
    `;
  }
});
