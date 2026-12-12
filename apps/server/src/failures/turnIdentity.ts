import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { classifyEffortRefusal } from "../provider/CodexEffortRefusal.ts";
import { identifyFailureCause } from "./causeKey.ts";

// Finalize the trigger's row inside the projection transaction. Only the opaque key for
// a free-text diagnostic or a fixed refusal template survives outside the source item.
export const freezeTurnIdentities = Effect.fn("FailureLedger.freezeTurnIdentities")(function* (
  sql: SqlClient.SqlClient,
  target: { item: string; attempt: number | undefined } | { after: number; through: number },
) {
  // Node binds numbers as doubles. The trigger's json_array uses an integer attempt.
  const filter =
    "item" in target
      ? target.attempt === undefined
        ? sql`e.attempt_id='turn:'||${target.item}`
        : sql`e.attempt_id='turn-retry:'||json_array(${target.item},cast(${target.attempt} as integer))`
      : sql`e.seq>${target.after} AND e.seq<=${target.through}`;
  const rows = yield* sql<{
    seq: number;
    stage: string;
    code: string | null;
    provider: string | null;
    message: string | null;
    verdict: string | null;
  }>`SELECT e.seq,e.stage,e.code,json_extract(e.facets,'$.provider') provider,
        json_type(i.payload_json,'$.failure.catalogAdvertised') verdict,
        substr(coalesce(json_extract(i.payload_json,'$.failure.message'),
          json_extract(i.payload_json,'$.message'),json_extract(i.payload_json,'$.error')),1,4096) message
      FROM failure_events e JOIN orchestration_v2_projection_turn_items i
        ON i.turn_item_id=json_extract(e.evidence,'$.turnItemId')
       AND i.thread_id=json_extract(e.evidence,'$.threadId')
      WHERE ${filter} AND e.occurred_at=i.updated_at AND e.producer='codeship'
        AND e.stage=i.type AND json_valid(i.payload_json)
        AND (e.code IS NULL OR e.code IN ('option_not_supported','reasoning_effort_refused'))
        AND e.attempt_id=CASE WHEN i.type='error' AND json_extract(i.payload_json,'$.retry.attempt')>=1
          THEN 'turn-retry:'||json_array(i.turn_item_id,json_extract(i.payload_json,'$.retry.attempt'))
          ELSE 'turn:'||i.turn_item_id END
        AND e.masked_template='[masked]'`;
  for (const row of rows) {
    const input = {
      component: "codeship",
      operation: row.stage,
      code: row.code,
      message: row.message,
      variant: { provider: row.provider },
    };
    const refusal = classifyEffortRefusal(input);
    const template = refusal
      ? 'The model "<MODEL>" does not support "reasoningEffort=<EFFORT>".'
      : row.code === null
        ? identifyFailureCause(input)?.key
        : undefined;
    const verdict = row.verdict === "true" || row.verdict === "false" ? row.verdict : null;
    if (!template && !(row.code === "option_not_supported" && verdict !== null)) continue;
    yield* sql`UPDATE failure_events SET masked_template=${template ?? "[masked]"},
        facets=json_set(facets,'$.catalogVerdict',${verdict})
      WHERE seq=${row.seq} AND length(cast(facets||environment||evidence||attempt_id||producer||stage||class||coalesce(retry_of,'')||coalesce(code,'') AS BLOB)) < 32512`;
  }
});
