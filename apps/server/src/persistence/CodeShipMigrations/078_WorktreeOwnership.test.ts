// @effect-diagnostics nodeBuiltinImport:off -- Tests verify symlink canonicalization in migration backfill.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeWorktreeOwnershipStore } from "../../workspace/WorktreeOwnershipStore.ts";
import { runMigrations } from "../Migrations.ts";

const layerTest = Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), NodeServices.layer);

it.effect(
  "078 creates workspaces, worktree_owners, worktree_backups, and codeship_worktree_owners_v1 and backfills canonical live owners",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-m078-" }));
      const realParent = NodePath.join(temp, "real-parent");
      const aliasParent = NodePath.join(temp, "alias-parent");
      yield* fs.makeDirectory(realParent, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(realParent, aliasParent, "junction"));
      const aliasedPath = NodePath.join(aliasParent, "wt-live");
      const canonicalPath = NodePath.join(realParent, "wt-live");

      yield* runMigrations({ toCodeShipMigrationInclusive: 77 });

      const beforeTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE name IN ('workspaces', 'worktree_owners', 'worktree_backups', 'worktree_ownership_meta', 'codeship_worktree_owners_v1')
      `;
      assert.deepStrictEqual(beforeTables, []);

      const insertThread = (
        id: string,
        payload: Record<string, unknown>,
        deletedAt: string | null = null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id,
          runtime_mode, interaction_mode, active_provider_thread_id,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, 'proj-1', ${id}, 'codex', 'codex',
          'full-access', 'default', NULL,
          '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z',
          ${(payload.archivedAt as string | null) ?? null}, ${deletedAt},
          ${JSON.stringify(payload)}
        )
      `;
      yield* insertThread("t-live", {
        worktreePath: aliasedPath,
        branch: "feat/live",
        archivedAt: null,
        settledOverride: null,
      });
      yield* insertThread("t-settled", {
        worktreePath: NodePath.join(realParent, "wt-settled"),
        branch: "feat/settled",
        archivedAt: null,
        settledOverride: "settled",
      });
      yield* insertThread("t-archived", {
        worktreePath: NodePath.join(realParent, "wt-archived"),
        branch: "feat/archived",
        archivedAt: "2026-12-09T00:00:00Z",
        settledOverride: null,
      });
      yield* insertThread(
        "t-deleted",
        {
          worktreePath: NodePath.join(realParent, "wt-deleted"),
          branch: "feat/deleted",
          archivedAt: null,
          settledOverride: null,
        },
        "2026-12-09T00:00:00Z",
      );

      yield* runMigrations();

      const afterObjects = yield* sql<{ readonly name: string; readonly type: string }>`
        SELECT name, type FROM sqlite_master
        WHERE name IN ('workspaces', 'worktree_owners', 'worktree_backups', 'worktree_ownership_meta', 'codeship_worktree_owners_v1')
        ORDER BY name
      `;
      assert.deepStrictEqual(afterObjects, [
        { name: "codeship_worktree_owners_v1", type: "view" },
        { name: "workspaces", type: "table" },
        { name: "worktree_backups", type: "table" },
        { name: "worktree_owners", type: "table" },
        { name: "worktree_ownership_meta", type: "table" },
      ]);

      const backfilled = yield* sql<{
        readonly canonical_path: string;
        readonly state: string;
        readonly branch: string | null;
        readonly thread_id: string | null;
      }>`
        SELECT canonical_path, state, branch, thread_id
        FROM codeship_worktree_owners_v1
        ORDER BY canonical_path
      `;
      assert.deepStrictEqual(backfilled, [
        {
          canonical_path: canonicalPath,
          state: "active",
          branch: "feat/live",
          thread_id: "t-live",
        },
      ]);

      const store = yield* makeWorktreeOwnershipStore({ bootEpoch: "epoch-m078" });
      assert.deepStrictEqual(
        (yield* store.listOwners(canonicalPath)).map((o) => o.threadId),
        ["t-live"],
      );
      assert.deepStrictEqual(
        (yield* store.listOwners(aliasedPath)).map((o) => o.threadId),
        ["t-live"],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
