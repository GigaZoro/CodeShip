import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Equality on the lookup key implies IS NOT NULL, including for older verdict-only readers.
  for (const field of ["head", "branch"] as const) {
    const key = `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.review.subject.${field}') END`;
    yield* sql.unsafe(`DROP INDEX IF EXISTS orchestration_v2_review_records_${field}`);
    yield* sql.unsafe(`
      CREATE INDEX orchestration_v2_review_records_${field}
      ON orchestration_v2_projection_subagents(
        ${key},
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.completedAt') END DESC,
        subagent_id
      ) WHERE ${key} IS NOT NULL
    `);
  }
});
