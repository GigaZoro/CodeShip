import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readAcceptedQuotaWorkflows } from "../../orchestration-v2/AutoWorkflowDemand.ts";
import { runMigrations } from "../Migrations.ts";

const BROKEN = "{broken";

it.effect("keeps a malformed subagent payload writable and workflow demand readable", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','project','example','custom','full-access','default','today','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('parent','thread',1,'custom','running','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('broken','thread','parent','node','custom','custom','app_owned','running','today','pending',${BROKEN})`;

    assert.deepStrictEqual(
      yield* sql`SELECT payload_json FROM orchestration_v2_projection_subagents`,
      [{ payload_json: BROKEN }],
    );
    assert.deepStrictEqual(yield* readAcceptedQuotaWorkflows(), []);

    // A valid participant whose declaring task holds the malformed payload.
    yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('member','thread','parent','node','custom','custom','app_owned','running','today','pending',
        ${JSON.stringify({ workflowParticipation: { participant: "critic", declaredBy: "broken" } })})`;
    assert.deepStrictEqual(yield* readAcceptedQuotaWorkflows(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("migrates a database that already holds a malformed subagent payload", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 56 });
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','project','example','custom','full-access','default','today','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('parent','thread',1,'custom','running','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('broken','thread','parent','node','custom','custom','app_owned','running','today','pending',${BROKEN})`;

    yield* runMigrations();

    const [index] = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_workflow_participants'`;
    assert.include(index?.sql, "json_valid(payload_json)");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rebuilds the unguarded index that migration 57 once created", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 57 });
    // The form 57 created before it built the guarded index directly.
    yield* sql`DROP INDEX orchestration_v2_workflow_participants`;
    yield* sql`
      CREATE INDEX orchestration_v2_workflow_participants
      ON orchestration_v2_projection_subagents (
        thread_id, COALESCE(json_extract(payload_json, '$.workflowParticipation.declaredBy'), subagent_id)
      ) WHERE json_type(payload_json, '$.workflowParticipation') = 'object'
    `;

    yield* runMigrations();

    const [index] = yield* sql<{ readonly sql: string }>`
      SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_workflow_participants'`;
    assert.include(index?.sql, "json_valid(payload_json)");
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('thread','project','example','custom','full-access','default','today','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
      VALUES ('parent','thread',1,'custom','running','today','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,parent_node_id,provider,driver,origin,status,updated_at,completion_delivery_state,payload_json)
      VALUES ('broken','thread','parent','node','custom','custom','app_owned','running','today','pending',${BROKEN})`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
