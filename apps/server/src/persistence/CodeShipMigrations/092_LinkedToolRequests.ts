import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A terminal's input and output may contain secrets. Keep only a digest and a read cursor.
  yield* sql`
    CREATE TABLE terminal_write_requests (
      request_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      terminal_id TEXT,
      cursor TEXT
    )
  `;
  yield* sql`CREATE INDEX terminal_write_requests_age ON terminal_write_requests(created_at)`;
  // Run history is best effort and gets pruned. A retry must still find an accepted request.
  yield* sql`
    CREATE TABLE scheduled_task_manual_requests (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
      result_json TEXT
    )
  `;
  yield* sql`CREATE INDEX scheduled_task_manual_requests_task ON scheduled_task_manual_requests(task_id)`;
});
