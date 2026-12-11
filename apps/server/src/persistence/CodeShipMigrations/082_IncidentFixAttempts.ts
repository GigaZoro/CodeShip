import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE monitoring_incidents (
      incident_id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL,
      owner_environment_id TEXT NOT NULL,
      owner_label TEXT,
      disposition TEXT NOT NULL CHECK (disposition IN ('code', 'tracking')),
      reproduced INTEGER NOT NULL CHECK (reproduced IN (0, 1)),
      last_seen_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE monitoring_incident_occurrences (
      incident_id INTEGER NOT NULL REFERENCES monitoring_incidents (incident_id),
      receipt_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      finding_code TEXT NOT NULL,
      PRIMARY KEY (incident_id, receipt_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX monitoring_incident_evidence
    ON monitoring_incident_occurrences (thread_id, finding_code, incident_id)
  `;
  yield* sql`
    CREATE TABLE incident_fix_attempts (
      incident_id INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      project_id TEXT NOT NULL,
      main_sha TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'open' CHECK (outcome IN ('open', 'fixed', 'failed', 'abandoned')),
      retire_outcome TEXT CHECK (retire_outcome IN ('fixed', 'failed', 'abandoned')),
      retire_command_id TEXT,
      pending_outcome TEXT CHECK (pending_outcome IN ('fixed', 'failed', 'abandoned')),
      outcome_refusal TEXT,
      finished_at TEXT,
      PRIMARY KEY (incident_id, ordinal)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX incident_fix_failures_by_head
    ON incident_fix_attempts (incident_id, main_sha) WHERE outcome = 'failed'
  `;
});
