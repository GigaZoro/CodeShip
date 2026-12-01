import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 57 first indexed json_type and json_extract without json_valid, so writing a
  // malformed subagent payload failed on databases that ran that form. AutoWorkflowDemand repeats each guarded expression exactly.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_workflow_participants`;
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
