import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Landing readiness reads every chat that links a pull request, deleted ones too, for evidence
  // on the same pull request (ProjectionStore.landingStates); few chats link one. Keep the
  // condition identical to that query's.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_request_links_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END IS NOT NULL
  `;
});
