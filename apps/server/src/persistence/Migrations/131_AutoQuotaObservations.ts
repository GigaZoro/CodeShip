import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE auto_quota_samples (
    entitlement TEXT NOT NULL, meter TEXT NOT NULL, observed_ms INTEGER NOT NULL, reset_ms INTEGER,
    percent_used REAL NOT NULL, PRIMARY KEY(entitlement, meter, observed_ms)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX auto_quota_samples_by_time ON auto_quota_samples(observed_ms)`;
  yield* sql`CREATE INDEX auto_quota_runs_by_account ON orchestration_v2_projection_runs(provider_instance_id, completed_at)`;
  yield* sql`CREATE INDEX auto_quota_events_by_attempt ON orchestration_v2_projection_provider_turns(run_attempt_id)
    WHERE run_attempt_id IS NOT NULL`;
});
