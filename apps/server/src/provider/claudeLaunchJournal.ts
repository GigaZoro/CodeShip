import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { ClaudeLaunch } from "../usage/claudeSpendAttribution.ts";

// Longer than two billing cycles, so a session that still has usage to attribute keeps its rows.
const RETENTION_MS = Duration.toMillis(Duration.days(70));

/** Which account ran each Claude session, and when: API credit spend is attributed from it. */
export const makeClaudeLaunchJournal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const openedAtMs = yield* Clock.currentTimeMillis;
  // Claude processes end with the server, so a launch still open belongs to an earlier one.
  yield* sql`UPDATE claude_launches SET ended_at_ms = ${openedAtMs} WHERE ended_at_ms IS NULL`;
  yield* sql`DELETE FROM claude_launches WHERE ended_at_ms < ${openedAtMs - RETENTION_MS}`;
  return {
    start: Effect.fn("ClaudeLaunchJournal.start")(function* (
      launch: Omit<ClaudeLaunch, "startedAtMs" | "endedAtMs">,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql<{ id: number }>`INSERT INTO claude_launches
        (session_id, instance_id, linked_plan_instance_id, history_dir, started_at_ms)
        VALUES (${launch.sessionId}, ${launch.instanceId}, ${launch.linkedPlanInstanceId},
          ${launch.historyDir}, ${now}) RETURNING id`;
      return rows[0]!.id;
    }),
    /** The process went on under another session id, as after /clear. */
    addSession: Effect.fn("ClaudeLaunchJournal.addSession")(function* (
      launchId: number,
      sessionId: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO claude_launches
        (launch_id, session_id, instance_id, linked_plan_instance_id, history_dir, started_at_ms)
        SELECT id, ${sessionId}, instance_id, linked_plan_instance_id, history_dir, ${now}
        FROM claude_launches AS launch WHERE id = ${launchId} AND NOT EXISTS (
          SELECT 1 FROM claude_launches WHERE launch_id = launch.id AND session_id = ${sessionId}
        )`;
    }),
    end: Effect.fn("ClaudeLaunchJournal.end")(function* (launchId: number) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE claude_launches SET ended_at_ms = ${now}
        WHERE ended_at_ms IS NULL AND (id = ${launchId} OR launch_id = ${launchId})`;
    }),
    read: Effect.suspend(
      () => sql<ClaudeLaunch>`SELECT session_id AS "sessionId", instance_id AS "instanceId",
      linked_plan_instance_id AS "linkedPlanInstanceId", history_dir AS "historyDir",
      started_at_ms AS "startedAtMs", ended_at_ms AS "endedAtMs"
      FROM claude_launches ORDER BY id`,
    ),
  };
});
