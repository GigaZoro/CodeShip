import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // NULL keeps an older peer's omission distinct from an explicit reset to implementation.
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN thread_intent TEXT`;
});
