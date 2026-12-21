import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The existing shell column holds the request. Older runs never recorded the effective shell.
  yield* sql`ALTER TABLE command_runs ADD COLUMN effective_shell TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN pipefail INTEGER`;
});
