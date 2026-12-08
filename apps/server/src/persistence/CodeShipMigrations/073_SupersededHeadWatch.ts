import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The branch, push-tracking ref, and observed baseline tip a command's checkout had as it
  // started, so only a subsequent push of that exact tracking ref past HEAD cancels a pure check.
  yield* sql`ALTER TABLE command_runs ADD COLUMN head_branch TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN push_tracking_ref TEXT`;
  yield* sql`ALTER TABLE command_runs ADD COLUMN push_baseline_tip TEXT`;
  // The server reads the active delegated tasks every few seconds to find reviews a push replaced.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_idx
    ON orchestration_v2_projection_subagents(status)
    WHERE status IN ('pending', 'running', 'waiting')
  `;
});
