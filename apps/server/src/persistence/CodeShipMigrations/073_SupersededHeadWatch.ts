import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The branch a command's checkout had as it started, so a push of that branch past its HEAD
  // cancels a check still running there.
  yield* sql`ALTER TABLE command_runs ADD COLUMN head_branch TEXT`;
  // The server reads the active delegated tasks every few seconds to find reviews a push replaced.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_idx
    ON orchestration_v2_projection_subagents(status)
    WHERE status IN ('pending', 'running', 'waiting')
  `;
});
