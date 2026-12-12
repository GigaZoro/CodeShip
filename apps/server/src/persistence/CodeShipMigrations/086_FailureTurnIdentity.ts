import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { turnCaptureTriggers } from "../../failures/ledger.ts";
import { recoverySchema } from "../../failures/recovery.ts";
import { freezeTurnIdentities } from "../../failures/turnIdentity.ts";
import * as ResumableMigration from "../ResumableMigration.ts";

export default ResumableMigration.make({
  cursor: Schema.Struct({ after: Schema.Int, head: Schema.Int }),
  start: { after: 0, head: -1 },
  step: Effect.fn("FailureLedger.pinIdentity")(function* ({ after, head }) {
    const sql = yield* SqlClient.SqlClient;
    if (head < 0) {
      for (const trigger of [...turnCaptureTriggers, recoverySchema[0]!]) {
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
    return { next: last === head ? undefined : { after: last, head }, progress: last / head };
  }),
});
