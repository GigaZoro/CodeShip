import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Subagent children copied their parent's issue links, so each one was listed under, and loaded,
// every issue its parent had linked. A link older than its thread can only be a copy.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const subagents = yield* sql<{ readonly threadId: string; readonly createdAt: string }>`
    SELECT thread_id AS "threadId", created_at AS "createdAt"
    FROM orchestration_v2_projection_threads
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_type(payload_json, '$.issues[0]') IS NOT NULL
    END
  `;
  for (const { threadId, createdAt } of subagents) {
    // unixepoch is NULL for a missing or unreadable linkedAt, which keeps that link.
    const inherited = sql`(
      unixepoch(json_extract(link.value, '$.linkedAt'), 'subsec') < unixepoch(${createdAt}, 'subsec')
    ) IS TRUE`;
    const hasInherited = sql`
      CASE WHEN json_valid(payload_json) THEN EXISTS (
        SELECT 1 FROM json_each(payload_json, '$.issues') AS link WHERE ${inherited}
      ) END
    `;
    const own = sql`
      SELECT link.value FROM json_each(payload_json, '$.issues') AS link
      WHERE NOT (${inherited}) ORDER BY link.key
    `;
    // A thread that never linked an issue has no issues field. A subquery's result loses its JSON
    // type, and without the outer json() json_set would store the array as a string.
    const withoutInherited = sql`
      CASE WHEN EXISTS (${own})
        THEN json_set(payload_json, '$.issues', json((SELECT json_group_array(json(value)) FROM (${own}))))
        ELSE json_remove(payload_json, '$.issues')
      END
    `;
    // Whole-thread events replace the thread on rebuild, so they must lose the copies too. The
    // unary `+` keeps SQLite on the per-stream index instead of walking every v2 event.
    yield* sql`
      UPDATE orchestration_events SET payload_json = ${withoutInherited}
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND event_type LIKE 'thread.%' AND +application_event_version = 2
        AND ${hasInherited}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = ${withoutInherited}
      WHERE thread_id = ${threadId} AND ${hasInherited}
    `;
  }
});
