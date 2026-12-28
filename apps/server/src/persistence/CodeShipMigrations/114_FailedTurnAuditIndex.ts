import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  auditCardFlag,
  delegateSubagentIdExpr,
  failedTurnAuditExpr,
  turnAttemptExpr,
} from "../../failures/ledger.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Build both samples in one pass over the projection. SQLite needs the complete retry
  // key in the index to avoid fetching the payload again for recovered errors.
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_failed_audit_idx
    ON orchestration_v2_projection_turn_items(
      ${auditCardFlag("")}, updated_at DESC, type, status, thread_id,
      ${delegateSubagentIdExpr()}, ${turnAttemptExpr("")}
    )
    WHERE ${failedTurnAuditExpr("")}
  `);
});
