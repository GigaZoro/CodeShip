import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN repo_wait_since TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN repo_wait_key TEXT`;
  yield* sql`
    CREATE INDEX scheduled_tasks_repo_wait ON scheduled_tasks(repo_wait_key, repo_wait_since, task_id)
    WHERE repo_wait_since IS NOT NULL
  `;
  // A pause, a different target or a new schedule ends the wait even if the due time coincides.
  yield* sql`
    CREATE TRIGGER scheduled_task_reset_repo_wait
    AFTER UPDATE OF enabled, project_id, thread_id, workspace_strategy_json, schedule_json ON scheduled_tasks
    WHEN NEW.repo_wait_since IS NOT NULL AND (
      NEW.enabled = 0 OR NEW.project_id IS NOT OLD.project_id OR NEW.thread_id IS NOT OLD.thread_id
      OR NEW.workspace_strategy_json IS NOT OLD.workspace_strategy_json
      OR NEW.schedule_json IS NOT OLD.schedule_json
    )
    BEGIN
      UPDATE scheduled_tasks SET repo_wait_since = NULL, repo_wait_key = NULL WHERE task_id = NEW.task_id;
    END
  `;
});
