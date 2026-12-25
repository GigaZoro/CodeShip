import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  commandAuditFailureSql,
  delegateSubagentIdExpr,
  delegateSubagentSql,
  subagentCaptureTriggers,
  turnCaptureTriggers,
} from "../../failures/ledger.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Covering expression index with TEXT affinity matching delegateTurnSql so audit queries
  // and live subagent triggers resolve turn items without scanning thread payload_json blobs.
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_subagent_lookup_idx
    ON orchestration_v2_projection_turn_items(
      thread_id,
      ${delegateSubagentIdExpr()},
      type,
      status,
      turn_item_id
    )
    WHERE type = 'subagent'
  `);

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_failed_delegate_idx
    ON orchestration_v2_projection_subagents(completed_at DESC, thread_id, subagent_id)
    WHERE status = 'failed'
      AND ${delegateSubagentSql()}
  `);

  yield* sql`
    CREATE INDEX IF NOT EXISTS scheduled_task_runs_failed_completed_idx
    ON scheduled_task_runs(completed_at DESC, run_id, started_at)
    WHERE outcome = 'failed'
  `;

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS command_runs_failed_audit_idx
    ON command_runs(ended_at DESC)
    WHERE ended_at IS NOT NULL
      AND ${commandAuditFailureSql()}
  `);

  // Recreate triggers so upgraded databases match failureSchema verbatim in capture drills.
  for (const trigger of [...turnCaptureTriggers, ...subagentCaptureTriggers]) {
    yield* sql.unsafe("DROP TRIGGER IF EXISTS " + trigger.split(" ")[2]);
    yield* sql.unsafe(trigger);
  }
});
