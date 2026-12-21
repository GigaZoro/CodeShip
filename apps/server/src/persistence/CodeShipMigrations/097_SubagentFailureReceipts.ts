import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  captureSubagents,
  subagentCaptureTriggers,
  turnCaptureTriggers,
} from "../../failures/ledger.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const trigger of [...turnCaptureTriggers, ...subagentCaptureTriggers]) {
    yield* sql.unsafe("DROP TRIGGER IF EXISTS " + trigger.split(" ")[2]);
    yield* sql.unsafe(trigger);
  }
  // Matches the turn backfill window, so the capture audit's week has no pre-install gap.
  yield* sql.unsafe(
    captureSubagents(
      "orchestration_v2_projection_subagents s",
      "s",
      "s.completed_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')",
      false,
    ),
  );
});
