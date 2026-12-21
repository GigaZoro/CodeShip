import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import backfill, { planWorkKeys } from "./088_ThreadWorkIdentity.ts";
import refresh from "./103_RefreshThreadWorkIdentity.ts";

it.effect(
  "backfills active chats and replay payloads without changing settled chats, explicit keys or missing parents",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, payload_json TEXT, deleted_at TEXT, archived_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_events(stream_id TEXT, aggregate_kind TEXT, event_type TEXT, application_event_version INTEGER, payload_json TEXT)`;
      yield* sql`CREATE TABLE scheduled_task_runs(thread_id TEXT, task_id TEXT)`;
      yield* sql`INSERT INTO scheduled_task_runs VALUES ('run','daily')`;
      yield* sql`INSERT INTO scheduled_task_runs VALUES ('legacy','legacy task')`;
      const rows = [
        { id: "child", lineage: { parentThreadId: "parent" } },
        { id: "parent", title: "Investigate AB#9452", settledOverride: "settled" },
        { id: "explicit", workKey: "AB#12", lineage: { parentThreadId: "parent" } },
        { id: "launched", launchedFrom: { threadId: "child" } },
        { id: "pr", pullRequests: [{ snapshot: { title: "Fix AB#912" } }] },
        { id: "run", title: "No issue" },
        { id: "legacy" },
        { id: "issue", issues: [{ tracker: "azure-devops", key: "42" }] },
        { id: "missing", lineage: { parentThreadId: "gone" } },
        { id: "cycle", lineage: { parentThreadId: "cycle" } },
      ];
      for (const row of rows) {
        const json = JSON.stringify(row);
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${row.id},${json},NULL,NULL)`;
        yield* sql`INSERT INTO orchestration_events VALUES (${row.id},'thread','thread.created',2,${json})`;
      }
      const preview = yield* planWorkKeys;
      const legacyKey = preview.find((row) => row.id === "legacy")?.key;
      assert.match(legacyKey ?? "", /^process:sha256:[0-9a-f]{64}$/);
      assert.equal(
        preview.filter((row) => row.key !== undefined && row.key === row.parentKey).length,
        2,
      );
      assert.isFalse(preview.some((row) => row.id === "parent"));
      yield* backfill;
      // These chats were launched by an installation that already ran the original migration.
      for (const row of [
        { id: "late", title: "Verify AB#14136" },
        { id: "deferred", launchedFrom: { threadId: "late" } },
        { id: "conflict", title: "AB#1 and AB#2" },
        { id: "done", title: "Fix AB#3", settledOverride: "settled" },
      ]) {
        const json = JSON.stringify(row);
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${row.id},${json},NULL,NULL)`;
        yield* sql`INSERT INTO orchestration_events VALUES (${row.id},'thread','thread.created',2,${json})`;
      }
      yield* refresh;
      yield* refresh;
      const keys =
        yield* sql`SELECT thread_id AS id,json_extract(payload_json,'$.workKey') AS workKey FROM orchestration_v2_projection_threads`;
      assert.deepEqual(Object.fromEntries(keys.map((row) => [row.id, row.workKey])), {
        parent: null,
        child: "AB#9452",
        explicit: "AB#12",
        launched: "AB#9452",
        pr: "AB#912",
        run: "process:daily",
        legacy: legacyKey,
        issue: "AB#42",
        missing: null,
        cycle: null,
        late: "AB#14136",
        deferred: "AB#14136",
        conflict: null,
        done: null,
      });
      const differences =
        yield* sql`SELECT 1 FROM orchestration_events e JOIN orchestration_v2_projection_threads t ON e.stream_id=t.thread_id WHERE e.payload_json<>t.payload_json`;
      assert.isEmpty(differences);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
