import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type queuedLandingReports, recordLandingEnd } from "../../failures/gateReports.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

export const LandingMigrationReports = Context.Reference<ReturnType<typeof queuedLandingReports>>(
  "t3/migrations/LandingReports",
  { defaultValue: () => Effect.succeed(() => undefined) },
);

export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.landingReceipts")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      head = (yield* sql<{
        head: number;
      }>`SELECT coalesce(max(rowid),0) head FROM command_runs`)[0]!.head;
    }
    const [page] = yield* sql<{ last: number | null }>`SELECT max(rowid) last FROM (
      SELECT rowid FROM command_runs WHERE rowid>${after} AND rowid<=${head} ORDER BY rowid LIMIT 256)`;
    const last = page?.last;
    if (!last) return { next: undefined, progress: 1 };
    const rows = yield* sql<{
      task_id: string;
      thread_id: string;
      ended_at: string;
      exit_code: number | null;
    }>`SELECT task_id,thread_id,ended_at,exit_code
      FROM command_runs WHERE rowid > ${after} AND rowid <= ${last}
        AND required_operation='landing' AND ended_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')
        AND ((status='exited' AND exit_code<>0) OR (status='lost' AND lost_reason='no-pid'))
      ORDER BY rowid`;
    if (rows.length) {
      const queued = yield* yield* LandingMigrationReports;
      for (const row of rows) yield* recordLandingEnd(sql, row, queued(row.task_id));
    }
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
