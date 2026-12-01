import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per update attempt, written by the server that started after it. The threads that
  // were warm at the handoff are kept so their first turn's cache reads can be read later.
  yield* sql`
    CREATE TABLE server_update_receipts (
      receipt_id TEXT PRIMARY KEY,
      settled_at TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      warm_thread_ids_json TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX server_update_receipts_settled_at ON server_update_receipts (settled_at)`;
  // A receipt counts the runs a restart cut from the notices written after its handoff.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_notice_updated_idx
    ON orchestration_v2_projection_turn_items(updated_at)
    WHERE type = 'system_notice'
  `;
});
