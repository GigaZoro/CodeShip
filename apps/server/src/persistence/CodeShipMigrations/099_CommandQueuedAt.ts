import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A queued command's start overwrites started_at, so its wait for memory or CPU is kept apart
  // and reported beside its run time. SQL NULL is a command that started at once.
  yield* sql`ALTER TABLE command_runs ADD COLUMN queued_at TEXT`;
});
