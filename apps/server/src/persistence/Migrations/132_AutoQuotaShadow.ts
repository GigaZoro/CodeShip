import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE auto_quota_shadow (
    request_key TEXT NOT NULL UNIQUE, project_key TEXT NOT NULL, work_class TEXT NOT NULL,
    mode TEXT NOT NULL, observed_ms INTEGER NOT NULL, event_cursor INTEGER NOT NULL,
    actual_route TEXT, proposed_route TEXT, legacy_route TEXT, rotation_route TEXT,
    reason TEXT, inventory TEXT, reset_ms INTEGER, requested_rounds INTEGER, funding_evidence TEXT NOT NULL
  )`;
  yield* sql`CREATE TRIGGER bound_auto_quota_shadow AFTER INSERT ON auto_quota_shadow
    BEGIN DELETE FROM auto_quota_shadow WHERE rowid <= NEW.rowid - 16384; END`;
});
