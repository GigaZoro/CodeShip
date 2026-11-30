import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A command's receipt: the checkout and commit it ran at, and the hash of the output tail its
  // end reported, so a report of the run can be checked against what the server recorded.
  yield* sql`ALTER TABLE command_runs ADD COLUMN worktree TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN head_commit TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN output_tail_sha256 TEXT`;
  yield* sql`CREATE INDEX command_runs_thread ON command_runs (thread_id)`;
});
