import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A chat's opening user message decides its scheduled and launched origin on every shell read.
  // ProjectionStore's `openingUserMessage` repeats this WHERE and ORDER BY exactly.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_opening_user_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user'
  `;
});
