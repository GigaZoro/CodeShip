import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // json_valid guards each JSON read because the table may already hold a malformed payload, which
  // would otherwise fail the index build and stop startup here. Migration 60 rebuilds the same
  // definition for databases that ran the earlier unguarded form of this migration.
  yield* sql`
    CREATE INDEX orchestration_v2_workflow_participants
    ON orchestration_v2_projection_subagents(
      thread_id,
      COALESCE(
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workflowParticipation.declaredBy') END,
        subagent_id
      )
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.workflowParticipation') END = 'object'
  `;
});
