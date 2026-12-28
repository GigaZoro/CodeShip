import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { failedTurnAuditExpr } from "../../failures/ledger.ts";
import createFailedTurnAuditIndex from "./114_FailedTurnAuditIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 114 was released with a filter SQLite could match to other queries on failed items.
  // A build reads the whole table, so an index that already has the corrected filter stays.
  const corrected = yield* sql`
    SELECT 1 FROM sqlite_schema
    WHERE type = 'index'
      AND name = 'orchestration_v2_projection_turn_items_failed_audit_idx'
      AND instr(sql, ${failedTurnAuditExpr("")}) > 0
  `;
  if (corrected.length > 0) return;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_failed_audit_idx`;
  yield* createFailedTurnAuditIndex;
});
