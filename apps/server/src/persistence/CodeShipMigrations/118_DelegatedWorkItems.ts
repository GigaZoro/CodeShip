import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { delegatedItemKey } from "../../orchestration-v2/DelegatedWorkKey.ts";
import { FREE_REVIEW_INTERRUPTIONS } from "../../orchestration-v2/reviewRecord.ts";

interface LegacyTask {
  readonly seq: number;
  readonly id: string;
  readonly parent: string;
  readonly child: string;
  readonly title: string | null;
  readonly scope: string | null;
  readonly prompt: string;
  readonly childKey: string | null;
  readonly parentKey: string | null;
  readonly part: number | null;
  readonly round: number | null;
  readonly reason: string | null;
  readonly started: string | null;
  readonly answered: string | null;
  readonly interrupted: string | null;
}

interface Placement {
  readonly cohort: string;
  readonly part: number;
  readonly round: number;
  readonly reason: string | null;
  answered: string | null;
  interruptions: number;
}

// A stored round numbered three can be an item's first. Keep parallel reviewers and
// interrupted starts together even if the original round was shared with a different item.
function place(row: LegacyTask, previous: Placement | undefined): Placement {
  const cohort = JSON.stringify([row.parent, row.part, row.round]);
  const joined =
    previous &&
    (previous.cohort === cohort ||
      ((previous.answered === null || (row.started !== null && previous.answered > row.started)) &&
        (row.reason === null || (previous.round === 1 && previous.reason === row.reason))));
  if (joined) {
    if (row.interrupted) previous.interruptions++;
    const answer =
      row.answered ?? (previous.interruptions > FREE_REVIEW_INTERRUPTIONS ? row.interrupted : null);
    if (answer && (!previous.answered || answer < previous.answered)) {
      previous.answered = answer;
    }
    return previous;
  }
  const split = row.reason !== null && previous !== undefined;
  return {
    cohort,
    part: (previous?.part ?? 1) + (split ? 1 : 0),
    round: split ? 1 : (previous?.round ?? 0) + 1,
    reason: row.reason,
    answered: row.answered,
    interruptions: row.interrupted ? 1 : 0,
  };
}

const BATCH = 128;
const encodePatch = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      workKey: Schema.String,
      review: Schema.optional(Schema.Struct({ part: Schema.Number, round: Schema.Number })),
    }),
  ),
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TABLE delegated_item_changes (
    id TEXT PRIMARY KEY, parent TEXT NOT NULL, patch TEXT NOT NULL
  )`;
  const latest = new Map<string, Placement>();
  const children = new Set<string>();
  // Projection row ids follow the insertion order even when completion or rollback
  // updates the payload. The event log alone need not retain each original launch.
  let cursor = 0;
  for (;;) {
    const rows = yield* sql<LegacyTask>`
      SELECT a.rowid AS seq, a.subagent_id AS id, a.thread_id AS parent,
        json_array(a.thread_id, a.child_thread_id, a.payload_json ->> '$.remoteChild.environmentId',
          a.payload_json ->> '$.remoteChild.threadId') AS child,
        a.payload_json ->> 'title' AS title, a.payload_json ->> 'scopeKey' AS scope,
        a.payload_json ->> 'prompt' AS prompt,
        CASE WHEN json_valid(c.payload_json) THEN c.payload_json ->> 'workKey' END AS childKey,
        CASE WHEN json_valid(p.payload_json) THEN p.payload_json ->> 'workKey' END AS parentKey,
        a.payload_json ->> '$.review.part' AS part, a.payload_json ->> '$.review.round' AS round,
        a.payload_json ->> '$.review.newPartReason' AS reason, a.started_at AS started,
        CASE WHEN a.payload_json ->> '$.review.unrecorded.cause' = 'server'
          THEN coalesce(a.completed_at, a.updated_at) END AS interrupted,
        CASE WHEN json_type(a.payload_json,'$.review.subject') = 'object'
          THEN CASE WHEN json_type(a.payload_json,'$.review.outcome') = 'object' THEN coalesce(a.completed_at, a.updated_at) END
          WHEN a.status = 'completed' THEN coalesce(a.completed_at, a.updated_at)
          WHEN json_type(a.payload_json,'$.review') = 'object' THEN coalesce(
            (SELECT min(completed_at) FROM orchestration_v2_projection_runs
              WHERE thread_id = a.child_thread_id AND status = 'completed'),
            (SELECT min(completed_at) FROM orchestration_v2_projection_subagents
              WHERE child_thread_id = a.child_thread_id AND thread_id = a.thread_id AND status = 'completed')
          ) END AS answered
      FROM orchestration_v2_projection_subagents a
      LEFT JOIN orchestration_v2_projection_threads c ON c.thread_id = a.child_thread_id
      LEFT JOIN orchestration_v2_projection_threads p ON p.thread_id = a.thread_id
      WHERE a.rowid > ${cursor} AND a.origin = 'app_owned'
        AND CASE WHEN json_valid(a.payload_json) THEN
          a.child_thread_id IS NOT NULL OR json_type(a.payload_json,'$.remoteChild') = 'object'
        END
      ORDER BY a.rowid LIMIT ${BATCH}`;
    if (rows.length === 0) break;
    const changes = [];
    for (const row of rows) {
      cursor = row.seq;
      // A continuation records another task for an existing child, not a new chat.
      if (children.has(row.child)) continue;
      children.add(row.child);
      const workKey = delegatedItemKey(
        {
          workKey: row.childKey !== row.parentKey ? (row.childKey ?? undefined) : undefined,
          title: row.title,
          scopeKey: row.scope ?? undefined,
          task: row.prompt ?? "",
        },
        { workKey: row.parentKey ?? undefined },
      );
      if (!workKey) continue;
      let review;
      if (row.part !== null && row.round !== null) {
        const placed = place(row, latest.get(workKey));
        latest.set(workKey, placed);
        review = { part: placed.part, round: placed.round };
      }
      changes.push({
        id: row.id,
        parent: row.parent,
        patch: yield* encodePatch({ workKey, review }),
      });
    }
    if (Arr.isArrayNonEmpty(changes))
      yield* sql`INSERT INTO delegated_item_changes ${sql.insert(changes)}`;
  }

  // Retained events must replay the same placements without changing verdicts or subjects.
  yield* sql`UPDATE orchestration_v2_projection_subagents AS a
    SET payload_json = json_patch(a.payload_json, change.patch)
    FROM delegated_item_changes AS change WHERE a.subagent_id = change.id`;
  yield* sql`UPDATE orchestration_events AS e
    SET payload_json = json_patch(e.payload_json, change.patch)
    FROM delegated_item_changes AS change
    WHERE e.aggregate_kind = 'thread' AND e.stream_id IN (SELECT DISTINCT parent FROM delegated_item_changes)
      AND e.stream_id = change.parent
      AND +e.application_event_version = 2 AND e.event_type = 'subagent.updated'
      AND CASE WHEN json_valid(e.payload_json) THEN e.payload_json ->> 'id' END = change.id`;
  yield* sql`DROP TABLE delegated_item_changes`;
  yield* sql`CREATE INDEX orchestration_v2_item_delegations
    ON orchestration_v2_projection_subagents(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workKey') END
    ) WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workKey') END IS NOT NULL`;
});
