import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN repo_wait_since TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN repo_wait_key TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN repo_retry_at TEXT`;
  yield* sql`
    CREATE INDEX scheduled_tasks_repo_wait ON scheduled_tasks(repo_wait_key, repo_wait_since, task_id)
    WHERE repo_wait_since IS NOT NULL
  `;
  // Sharing and backoff can move the next run without changing schedule_json. Priority belongs
  // only to the retry we scheduled, even when another writer moves the timer.
  yield* sql`
    CREATE TRIGGER scheduled_task_reset_repo_wait
    AFTER UPDATE OF next_run_at, last_run_status, enabled, project_id, thread_id, thread_mode,
      interaction_mode, workspace_strategy_json, schedule_json ON scheduled_tasks
    WHEN NEW.repo_wait_since IS NOT NULL AND (
      NEW.repo_retry_at IS NULL OR NEW.next_run_at IS NOT NEW.repo_retry_at
      OR NEW.last_run_status = 'running' OR NEW.enabled = 0
      OR NEW.project_id IS NOT OLD.project_id OR NEW.thread_id IS NOT OLD.thread_id
      OR NEW.thread_mode IS NOT OLD.thread_mode OR NEW.interaction_mode IS NOT OLD.interaction_mode
      OR NEW.workspace_strategy_json IS NOT OLD.workspace_strategy_json
      OR NEW.schedule_json IS NOT OLD.schedule_json
    )
    BEGIN
      UPDATE scheduled_tasks SET repo_wait_since = NULL, repo_wait_key = NULL, repo_retry_at = NULL
      WHERE task_id = NEW.task_id;
    END
  `;
});
