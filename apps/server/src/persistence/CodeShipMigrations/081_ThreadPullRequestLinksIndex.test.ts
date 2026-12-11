import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const pullRequestLinksPlan = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly detail: string }>`
    EXPLAIN QUERY PLAN
    SELECT thread.thread_id, link.value
    FROM orchestration_v2_projection_threads AS thread
    CROSS JOIN json_each(
      CASE WHEN json_valid(thread.payload_json) THEN thread.payload_json ELSE '{}' END,
      '$.pullRequests'
    ) AS link
    WHERE CASE WHEN json_valid(thread.payload_json) THEN json_type(thread.payload_json, '$.pullRequests[0]') END IS NOT NULL
  `;
  return rows.map((row) => row.detail).join("\n");
});

it.effect("081 reads only the chats that link a pull request", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toCodeShipMigrationInclusive: 80 });
    assert.match(yield* pullRequestLinksPlan, /\bSCAN thread\b(?! USING)/u);

    yield* runMigrations();

    assert.match(
      yield* pullRequestLinksPlan,
      /SCAN thread USING INDEX orchestration_v2_projection_threads_pull_request_links_idx/u,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
