import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Durable incident fix ownership, fencing revisions, persisted launch identities,
 * claim/dismissal audit histories, and the daily whole-commit revert ledger.
 */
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
      claim_revision INTEGER NOT NULL DEFAULT 0 CHECK (claim_revision >= 0),
      required_platform TEXT CHECK (required_platform IN ('linux', 'darwin', 'windows')),
      pending_owner_reason TEXT,
      pending_owner_updated_at TEXT,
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
      claim_revision INTEGER NOT NULL CHECK (claim_revision >= 1),
      project_id TEXT NOT NULL,
      owner_environment_id TEXT NOT NULL,
      entry_point TEXT NOT NULL DEFAULT 'starter'
        CHECK (entry_point IN ('monitoring', 'starter', 'manual', 'chat_doctor', 'peer')),
      launch_command_id TEXT NOT NULL,
      launch_thread_id TEXT NOT NULL,
      launch_message_id TEXT NOT NULL,
      main_sha TEXT NOT NULL,
      required_platform TEXT CHECK (required_platform IN ('linux', 'darwin', 'windows')),
      outcome TEXT NOT NULL DEFAULT 'open'
        CHECK (outcome IN ('open', 'fixed', 'failed', 'abandoned')),
      retire_outcome TEXT CHECK (retire_outcome IN ('fixed', 'failed', 'abandoned')),
      retire_command_id TEXT,
      pending_outcome TEXT CHECK (pending_outcome IN ('fixed', 'failed', 'abandoned')),
      outcome_refusal TEXT,
      revert_culprit_sha TEXT,
      started_at TEXT NOT NULL,
      worker_completed_at TEXT,
      finished_at TEXT,
      PRIMARY KEY (incident_id, ordinal),
      UNIQUE (launch_thread_id),
      UNIQUE (launch_command_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX incident_fix_failures_by_head
    ON incident_fix_attempts (incident_id, main_sha) WHERE outcome = 'failed'
  `;
  yield* sql`
    CREATE TABLE incident_claim_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      incident_id INTEGER NOT NULL,
      attempt_ordinal INTEGER,
      claim_revision INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      entry_point TEXT,
      owner_environment_id TEXT,
      launch_thread_id TEXT,
      detail TEXT,
      recorded_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX incident_claim_history_by_incident
    ON incident_claim_history (incident_id, id)
  `;
  yield* sql`
    CREATE TABLE monitoring_fix_chat_dismissal_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('dismissed', 'restored')),
      recorded_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX monitoring_fix_chat_dismissal_history_by_thread
    ON monitoring_fix_chat_dismissal_history (thread_id, id)
  `;
  yield* sql`
    CREATE TABLE incident_fix_reverts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      incident_id INTEGER NOT NULL,
      attempt_ordinal INTEGER NOT NULL,
      claim_revision INTEGER NOT NULL,
      culprit_sha TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('linux', 'darwin', 'windows')),
      verdict_at TEXT NOT NULL,
      authorized_at TEXT NOT NULL,
      revert_day TEXT NOT NULL,
      UNIQUE (incident_id, attempt_ordinal)
    )
  `;
  yield* sql`
    CREATE INDEX incident_fix_reverts_by_day
    ON incident_fix_reverts (revert_day, id)
  `;
});
