import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE auto_decision_events (
    id INTEGER PRIMARY KEY, observed_at TEXT NOT NULL, kind TEXT NOT NULL, thread_id TEXT NOT NULL,
    run_id TEXT, demand_id TEXT, detail_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX auto_decision_events_observed_at ON auto_decision_events(observed_at)`;
  yield* sql`CREATE TRIGGER bound_auto_decision_events AFTER INSERT ON auto_decision_events
    BEGIN DELETE FROM auto_decision_events WHERE id <= NEW.id - 16384; END`;
});
