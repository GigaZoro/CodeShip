import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE command_runs ADD COLUMN expected_assertion TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN assertion_outcome TEXT
    CHECK (assertion_outcome IS NULL OR (expected_assertion IS NOT NULL AND required_operation IS NULL
      AND assertion_outcome IN ('matched','unconfirmed','unexpected_pass')))`;
});
