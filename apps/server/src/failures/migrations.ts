import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ResumableMigration from "../persistence/ResumableMigration.ts";
import { recoverySchema } from "./recovery.ts";
import { captureTurnItems, failureSchema } from "./ledger.ts";

export const createLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE command_runs ADD COLUMN required_operation TEXT`;
  yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN prompt_message_id TEXT`;
  yield* sql`CREATE INDEX scheduled_run_prompt ON scheduled_task_runs(prompt_message_id) WHERE prompt_message_id IS NOT NULL`;
  for (const statement of [...failureSchema, ...recoverySchema]) yield* sql.unsafe(statement);
});

export const backfillLedger = ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int, since: Schema.String }),
  start: { after: 0, head: -1, since: "" },
  step: Effect.fn("FailureLedger.backfill")(function* (cursor) {
    const sql = yield* SqlClient.SqlClient;
    const window =
      cursor.head >= 0
        ? cursor
        : (yield* sql<{ head: number; since: string }>`
      SELECT coalesce(max(rowid),0) AS head, strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days') AS since
      FROM orchestration_v2_projection_turn_items
    `)[0]!;
    const [page] = yield* sql<{ last: number | null }>`
      SELECT max(rowid) AS last FROM (
        SELECT rowid FROM orchestration_v2_projection_turn_items
        WHERE rowid > ${cursor.after} AND rowid <= ${window.head} ORDER BY rowid LIMIT 256
      )
    `;
    const last = page?.last;
    if (last == null) return { next: undefined, progress: 1 };
    yield* sql.unsafe(
      captureTurnItems(
        "orchestration_v2_projection_turn_items",
        "i.rowid > ? AND i.rowid <= ? AND i.updated_at >= ?",
      ),
      [cursor.after, last, window.since],
    );
    return {
      next: last === window.head ? undefined : { ...window, after: last },
      progress: last / window.head,
    };
  }),
});
