import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Review records are read newest first by commit or branch. ProjectionStore repeats each guarded expression exactly.
  for (const field of ["head", "branch"] as const) {
    yield* sql.unsafe(`
      CREATE INDEX IF NOT EXISTS orchestration_v2_review_records_${field}
      ON orchestration_v2_projection_subagents(
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.review.subject.${field}') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.completedAt') END DESC,
        subagent_id
      )
      WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.review.outcome') END = 'object'
    `);
  }
});
