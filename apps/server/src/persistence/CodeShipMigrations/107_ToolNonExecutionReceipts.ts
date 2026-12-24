import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { toolNonExecutionKindSql, turnCaptureTriggers } from "../../failures/ledger.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.toolNonExecution")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      for (const trigger of turnCaptureTriggers) {
        yield* sql.unsafe("DROP TRIGGER IF EXISTS " + trigger.split(" ")[2]);
        yield* sql.unsafe(trigger);
      }
      head = (yield* sql<{
        head: number;
      }>`SELECT coalesce(max(seq),0) head FROM failure_events`)[0]!.head;
    }
    const [page] = yield* sql<{ last: number | null }>`SELECT max(seq) last FROM (
      SELECT seq FROM failure_events WHERE seq>${after} AND seq<=${head} ORDER BY seq LIMIT 256)`;
    const last = page?.last;
    if (last == null) return { next: undefined, progress: 1 };

    // A projected item can outlive or replace the original evidence. Require the same occurrence.
    const rows = yield* sql.unsafe<{
      seq: number;
      day: string;
      signature: string;
      stage: string;
      kind: string;
      compact: number;
    }>(
      `SELECT e.seq,substr(e.occurred_at,1,10) day,json_array(e.producer,e.stage,e.class,e.code) signature,
        e.stage,${toolNonExecutionKindSql} AS kind,
        EXISTS(SELECT 1 FROM failure_overflow o WHERE o.attempt_id=e.attempt_id) compact
      FROM failure_events e JOIN orchestration_v2_projection_turn_items i
        ON i.turn_item_id=CASE WHEN json_valid(e.evidence) THEN json_extract(e.evidence,'$.turnItemId') END
      WHERE e.seq>? AND e.seq<=? AND e.producer='codeship' AND e.stage=i.type
        AND e.attempt_id='turn:'||i.turn_item_id AND e.retry_of IS NULL AND e.occurred_at=i.updated_at
        AND i.thread_id=json_extract(e.evidence,'$.threadId') AND i.run_id IS json_extract(e.evidence,'$.runId')
        AND ((e.class='turn_failed' AND e.code IS NULL) OR
          (e.stage='dynamic_tool' AND e.class='contract_violation' AND e.code='mcp_is_error'))
        AND kind IS NOT NULL`,
      [after, last],
    );
    for (const row of rows) {
      // failure_events caps each row at 32768 bytes; a row the longer class would overflow keeps its class.
      const updated =
        yield* sql`UPDATE failure_events SET class='tool_not_executed',code=${row.kind},
        masked_template='[masked]' WHERE seq=${row.seq} AND length(cast(attempt_id||coalesce(retry_of,'')||
          producer||stage||'tool_not_executed'||${row.kind}||'[masked]'||facets||environment||evidence AS BLOB))<=32768
        RETURNING seq`;
      if (!updated.length) continue;
      // Daily retention follows occurrence time, so the original bucket may already have expired.
      const moved =
        yield* sql`UPDATE failure_daily SET events=events-1,overflow=overflow-${row.compact}
        WHERE day=${row.day} AND signature=${row.signature} AND events>0 AND overflow>=${row.compact}
        RETURNING events`;
      if (!moved.length) continue;
      yield* sql`DELETE FROM failure_daily WHERE day=${row.day} AND signature=${row.signature} AND events=0`;
      yield* sql`INSERT INTO failure_daily(day,signature,events,overflow)
        VALUES(${row.day},json_array('codeship',${row.stage},'tool_not_executed',${row.kind}),1,${row.compact})
        ON CONFLICT(day,signature) DO UPDATE SET events=events+1,overflow=overflow+excluded.overflow`;
    }
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
