import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { turnCaptureTriggers } from "../../failures/ledger.ts";
import { retryRecoveryTrigger } from "../../failures/recovery.ts";
import { freezeTurnIdentities } from "../../failures/turnIdentity.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.pinIdentity")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      for (const trigger of [...turnCaptureTriggers, retryRecoveryTrigger]) {
        const name = trigger.split(" ")[2]!;
        yield* sql.unsafe("DROP TRIGGER IF EXISTS " + name);
        yield* sql.unsafe(trigger);
      }
      head = (yield* sql<{
        head: number;
      }>`SELECT coalesce(max(seq),0) head FROM failure_events`)[0]!.head;
    }
    const last = (yield* sql<{ last: number | null }>`SELECT max(seq) last FROM (
      SELECT seq FROM failure_events WHERE seq>${after} AND seq<=${head} ORDER BY seq LIMIT 256)`)[0]
      ?.last;
    if (!last) return { next: undefined, progress: 1 };
    yield* freezeTurnIdentities(sql, { after, through: last });
    // Older recovery records relied on a join to an attempt that expires first.
    // Its lower sequence means the attempt was frozen in this page or a previous one.
    yield* sql`UPDATE failure_events AS recovered
      SET masked_template=attempt.masked_template,
          facets=json_set(recovered.facets,'$.catalogVerdict',json_extract(attempt.facets,'$.catalogVerdict'))
      FROM failure_events AS attempt
      WHERE recovered.seq>${after} AND recovered.seq<=${last}
        AND recovered.class IN ('heal','rotation') AND recovered.masked_template='[masked]'
        AND recovered.attempt_id='heal:'||attempt.attempt_id AND recovered.retry_of=attempt.attempt_id
        AND attempt.attempt_id GLOB 'turn-retry:*' AND attempt.seq<recovered.seq
        AND recovered.producer='codeship' AND attempt.producer='codeship'
        AND length(cast(recovered.facets||recovered.environment||recovered.evidence||recovered.attempt_id||
          recovered.producer||recovered.stage||recovered.class||recovered.retry_of||coalesce(recovered.code,'')||
          attempt.masked_template AS BLOB)) < 32512`;
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
