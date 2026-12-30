import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createUsageStopReplay } from "./037_UsageStopReplay.ts";
import { createUsageStopTriggers, guardedSteer } from "./116_UsageStopLineage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Databases that already ran 116 keep their captured evidence, even after event pruning.
  yield* sql`DROP TRIGGER usage_stop_capture`;
  yield* sql`DROP TRIGGER usage_stop_prune_steer`;
  yield* createUsageStopTriggers;

  const key = guardedSteer(sql, "");
  yield* sql`DROP INDEX usage_stop_commanded_steer_idx`;
  yield* sql`CREATE INDEX usage_stop_commanded_steer_idx ON orchestration_events (
    ${key.run}, ${key.node}
  ) WHERE ${key.predicate}`;

  // Match the partial index exactly. Unary + strips TEXT affinity for both expression keys.
  const steer = guardedSteer(sql, "steer.");
  const message = sql.literal("d.initiating_message_id");
  const commanded = sql`EXISTS (
    SELECT 1 FROM orchestration_events steer
    WHERE ${steer.predicate}
      AND ${steer.run} = +attempt.run_id
      AND ${steer.node} = +attempt.root_node_id
      AND ${steer.message} IS NOT ${message}
      AND NOT EXISTS (SELECT 1 FROM usage_stop_missed_steers missed
        WHERE missed.provider_turn_id = ${steer.providerTurn}
          AND missed.message_id = ${steer.message})
  )`;
  yield* sql`DROP VIEW usage_stop_replay`;
  yield* createUsageStopReplay(sql, commanded, {
    message,
    joins: sql`LEFT JOIN orchestration_v2_projection_run_attempts attempt ON attempt.attempt_id = d.attempt_id`,
  });
});
