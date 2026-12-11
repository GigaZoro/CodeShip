import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing totals include both probes and text generation. Never backfill from untagged
  // history: a merged account uses the same provider id for plan calls and API calls.
  yield* sql`CREATE TABLE IF NOT EXISTS api_credit_check_usage (
    check_id INTEGER PRIMARY KEY AUTOINCREMENT,
    instance_id TEXT NOT NULL,
    cycle_end TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('text_generation', 'credit_check')),
    started_at TEXT NOT NULL,
    tokens_json TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS api_credit_check_usage_account_idx
    ON api_credit_check_usage(instance_id, cycle_end)`;
  yield* sql`CREATE INDEX IF NOT EXISTS text_generation_usage_provider_time_idx
    ON text_generation_usage(provider_instance_id, occurred_at)`;
});
