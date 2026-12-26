import { titleWorkKeys } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { scheduledTaskWorkKey } from "../../scheduledTasks/scheduledTaskWorkKey.ts";

// Read just active chats and their ancestors. UNION breaks malformed cycles, and a settled
// parent can still identify live children without changing the parent's own history.
const candidates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly thread_id: string;
    readonly payload_json: string;
    readonly task_id: string | null;
    readonly active: number;
  }>`
    WITH RECURSIVE active(id) AS (
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND archived_at IS NULL
        AND CASE WHEN json_valid(payload_json) THEN
          coalesce(json_extract(payload_json,'$.settledOverride'),'') NOT IN ('settled',1)
          AND (json_extract(payload_json,'$.settledAt') IS NULL OR
            json_extract(payload_json,'$.settledOverride') IN ('active',0) OR
            json_extract(payload_json,'$.unsettledAt') > json_extract(payload_json,'$.settledAt'))
        END
    ), wanted(id) AS (
      SELECT id FROM active
      UNION
      SELECT coalesce(json_extract(t.payload_json,'$.lineage.parentThreadId'),json_extract(t.payload_json,'$.launchedFrom.threadId'))
      FROM wanted JOIN orchestration_v2_projection_threads t ON t.thread_id=wanted.id
      WHERE t.deleted_at IS NULL AND json_valid(t.payload_json)
    ), scheduled AS (
      SELECT thread_id, min(task_id) AS task_id FROM scheduled_task_runs
      WHERE thread_id IN (SELECT id FROM wanted)
      GROUP BY thread_id HAVING count(DISTINCT task_id)=1
    )
    SELECT t.thread_id,t.payload_json,s.task_id, a.id IS NOT NULL AS active
    FROM wanted JOIN orchestration_v2_projection_threads t ON t.thread_id=wanted.id
    LEFT JOIN active a ON a.id=t.thread_id LEFT JOIN scheduled s ON s.thread_id=t.thread_id
    WHERE t.deleted_at IS NULL AND json_valid(t.payload_json)
  `;
});

interface LegacyThread {
  readonly workKey?: string;
  readonly title?: string;
  readonly lineage?: { readonly parentThreadId?: string | null };
  readonly launchedFrom?: { readonly threadId: string };
  readonly issues?: ReadonlyArray<{ readonly tracker: string; readonly key: string }>;
  readonly pullRequests?: ReadonlyArray<{
    readonly url: string;
    readonly source: string;
    readonly snapshot?: { readonly title: string } | null;
  }>;
  readonly linkedPullRequest?: { readonly url: string } | null;
}

function unique(values: ReadonlyArray<string>) {
  const keys = new Set(values);
  return keys.size === 1 ? values[0] : undefined;
}

/** Separate planning from updates so the exact lookup can run against a read-only snapshot. */
export const planWorkKeys = Effect.gen(function* () {
  const rows = yield* candidates;
  const threads = new Map(
    rows.map((row) => {
      const thread = JSON.parse(row.payload_json) as LegacyThread;
      const prs = thread.pullRequests?.filter((pr) => pr.source !== "stack-dismissed") ?? [];
      const urls = prs.map((pr) => pr.url);
      if (thread.linkedPullRequest?.url) urls.push(thread.linkedPullRequest.url);
      const issues = (thread.issues ?? []).filter(
        (i) => i.tracker === "azure-devops" && /^[1-9][0-9]{0,15}$/.test(i.key),
      );
      const references = [
        ...issues.map((issue) => "AB#" + issue.key),
        ...titleWorkKeys(thread.title),
        ...prs.flatMap((pr) => titleWorkKeys(pr.snapshot?.title)),
      ];
      // Links are distinct by tracker, host and scope. Even two equal numbers can name
      // different items. Neither a title nor a shared PR resolves conflicting links.
      const multipleLinks = (thread.issues?.length ?? 0) > 1;
      const key = multipleLinks ? undefined : unique(references);
      const processKey = row.task_id ? scheduledTaskWorkKey(row.task_id) : undefined;
      return [
        row.thread_id,
        {
          active: row.active === 1,
          explicit: thread.workKey,
          key,
          ambiguous: multipleLinks || (key === undefined && references.length > 0),
          processKey,
          urls,
          parent: thread.lineage?.parentThreadId ?? thread.launchedFrom?.threadId,
        },
      ] as const;
    }),
  );
  const prKeys = new Map<string, Set<string>>();
  for (const thread of threads.values()) {
    const key = thread.explicit ?? thread.key;
    if (!key) continue;
    for (const url of thread.urls) {
      const keys = prKeys.get(url) ?? new Set<string>();
      keys.add(key);
      prKeys.set(url, keys);
    }
  }
  const resolve = (id: string) => {
    const seen = new Set<string>();
    let cursor: string | undefined = id;
    let key: string | undefined;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const thread = threads.get(cursor);
      if (!thread) break;
      if (thread.explicit || thread.processKey) return thread.explicit ?? thread.processKey;
      if (!thread.ambiguous) {
        key =
          thread.key ?? unique(thread.urls.flatMap((url) => [...(prKeys.get(url) ?? [])])) ?? key;
      }
      cursor = thread.parent;
    }
    return key;
  };
  return [...threads].flatMap(([id, thread]) =>
    thread.active
      ? [
          {
            id,
            existing: thread.explicit,
            key: resolve(id),
            parentId: thread.parent,
            parentKey: thread.parent ? resolve(thread.parent) : undefined,
          },
        ]
      : [],
  );
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const row of yield* planWorkKeys) {
    if (row.existing || !row.key) continue;
    // Whole-thread events replace the entire payload during replay. Leave delta events alone.
    yield* sql`
      UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.workKey',${row.key})
      WHERE aggregate_kind='thread' AND stream_id=${row.id} AND +application_event_version=2
        AND event_type LIKE 'thread.%' AND CASE WHEN json_valid(payload_json) THEN
          json_extract(payload_json,'$.id')=${row.id} AND json_type(payload_json,'$.workKey') IS NULL END
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.workKey',${row.key})
      WHERE thread_id=${row.id} AND json_type(payload_json,'$.workKey') IS NULL
    `;
  }
});
