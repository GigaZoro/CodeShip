import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A refused command leaves no task, so this is the only record of where its chat still has to work.
  yield* sql`CREATE TABLE command_slot_refusals (
    thread_id TEXT NOT NULL,
    checkout_path TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, checkout_path)
  )`;
});
