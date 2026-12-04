import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // CPU seconds the command's cgroup used, last sampled while it ran or as it was stopped, so a
  // receipt shows a command that burned cores after its run ended.
  yield* sql`ALTER TABLE command_runs ADD COLUMN cpu_seconds REAL`;
});
