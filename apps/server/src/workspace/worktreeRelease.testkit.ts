/**
 * The projection tables the release command reads from CodeShip's database. Every test that builds
 * such a database takes them from here, so a query that reads one more table cannot break some.
 */
export const RELEASE_PROJECTION_TABLES_SQL = `
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    provider_instance_id TEXT,
    deleted_at TEXT,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL,
    completed_at TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_turn_items (
    turn_item_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    ordinal INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_provider_sessions (
    provider_session_id TEXT PRIMARY KEY,
    provider_instance_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_provider_session_bindings (
    provider_session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_subagents (
    subagent_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    child_thread_id TEXT,
    origin TEXT NOT NULL,
    status TEXT NOT NULL,
    completed_at TEXT,
    updated_at TEXT NOT NULL
  );
`;
