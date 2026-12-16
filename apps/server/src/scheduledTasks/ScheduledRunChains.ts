import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const SQL_CHUNK = 400;
/** A catch-up run launches under the key of the scheduled fire it makes up. */
export const launchKey = (runRecordId: string) => runRecordId.replace(/:catch_up$/, ":scheduled");
// A run is stamped just before its message is dispatched.
export const ORIGIN_SLACK_MS = 5_000;
const CONTINUATION_PREFIXES = [
  "limit-resume:",
  "message:restart-continuation:",
  "async-answer:",
] as const;
export const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "interrupted", "cancelled"]);

export interface ScheduledRunRow {
  readonly run_id: string;
  readonly task_id: string;
  readonly started_at: string;
  readonly prompt_message_id: string | null;
  readonly outcome: string;
  readonly thread_id: string | null;
}

interface OrchestrationRun {
  readonly runId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly requestedAtMs: number;
  readonly messageId: string | null;
  readonly continuationOf: ReadonlyArray<string>;
  readonly model: string | null;
}

interface OrchestrationRunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly ordinal: number;
  readonly status: string;
  readonly requested_at: string;
  readonly message_id: string | null;
  readonly automatic_of: string | null;
  readonly restart_of: string | null;
  readonly wake_of: string | null;
  readonly model: string | null;
}

const toOrchestrationRun = (row: OrchestrationRunRow): OrchestrationRun => ({
  runId: row.run_id,
  ordinal: row.ordinal,
  status: row.status,
  requestedAtMs: Date.parse(row.requested_at),
  messageId: row.message_id,
  continuationOf: [row.automatic_of, row.restart_of, row.wake_of].filter(
    (id): id is string => id !== null,
  ),
  model: row.model,
});

/**
 * Health and reports need a unique prompt match. Only historical statistics can estimate
 * a missing prompt by taking the earliest unclaimed run of that task after dispatch.
 */
const matchOrigins = (
  threadRuns: ReadonlyArray<OrchestrationRun>,
  scheduledRuns: ReadonlyArray<ScheduledRunRow>,
  exactOnly: boolean,
): ReadonlyMap<string, OrchestrationRun> => {
  const byMessageId = new Map<string, OrchestrationRun | null>();
  for (const run of threadRuns)
    if (run.messageId !== null)
      byMessageId.set(run.messageId, byMessageId.has(run.messageId) ? null : run);
  const origins = new Map<string, OrchestrationRun>();
  const occurrences = Map.groupBy(
    scheduledRuns,
    (run) => run.prompt_message_id ?? `scheduled-task-message:${launchKey(run.run_id)}`,
  );
  const claimed = new Set<string>();
  for (const [prompt, matches] of occurrences) {
    const exact = byMessageId.get(prompt);
    const [run] = matches;
    if (exact == null || !run || matches.length !== 1) continue;
    origins.set(run.run_id, exact);
    claimed.add(exact.runId);
  }
  if (exactOnly) return origins;
  const taskIds = [...new Set(scheduledRuns.map((run) => run.task_id))];
  const candidatesByTask = new Map<string, OrchestrationRun[]>();
  for (const run of threadRuns) {
    const messageId = run.messageId;
    if (messageId === null || claimed.has(run.runId)) continue;
    const taskId = taskIds.find((id) => messageId.startsWith(`scheduled-task-message:${id}:`));
    if (taskId === undefined) continue;
    const list = candidatesByTask.get(taskId) ?? [];
    list.push(run);
    candidatesByTask.set(taskId, list);
  }
  for (const list of candidatesByTask.values())
    list.sort((a, b) => a.requestedAtMs - b.requestedAtMs);
  const next = new Map<string, number>();
  const byStart = [...scheduledRuns].sort(
    (a, b) => Date.parse(a.started_at) - Date.parse(b.started_at),
  );
  for (const run of byStart) {
    if (origins.has(run.run_id) || run.prompt_message_id !== null) continue;
    const candidates = candidatesByTask.get(run.task_id) ?? [];
    const startedMs = Date.parse(run.started_at) - ORIGIN_SLACK_MS;
    let index = next.get(run.task_id) ?? 0;
    while (index < candidates.length && candidates[index]!.requestedAtMs < startedMs) index += 1;
    const origin = candidates[index];
    next.set(run.task_id, index + 1);
    if (origin !== undefined) origins.set(run.run_id, origin);
  }
  return origins;
};

/**
 * Follow explicit links to earlier runs. Only legacy statistics use the previous run
 * for a continuation message without a link.
 */
const continuationsOf = (
  threadRuns: ReadonlyArray<OrchestrationRun>,
  exactOnly: boolean,
): ReadonlyMap<string, ReadonlyArray<OrchestrationRun>> => {
  const loaded = new Set<string>();
  const children = new Map<string, OrchestrationRun[]>();
  threadRuns.forEach((run, index) => {
    const explicit = run.continuationOf.find((id) => loaded.has(id));
    loaded.add(run.runId);
    const parent =
      explicit ??
      (!exactOnly &&
      run.continuationOf.length === 0 &&
      run.messageId !== null &&
      CONTINUATION_PREFIXES.some((prefix) => run.messageId!.startsWith(prefix))
        ? threadRuns[index - 1]?.runId
        : undefined);
    if (parent === undefined) return;
    const list = children.get(parent) ?? [];
    list.push(run);
    children.set(parent, list);
  });
  return children;
};

/** The origin and every run that continues it, in thread order. */
const chainFrom = (
  continuations: ReadonlyMap<string, ReadonlyArray<OrchestrationRun>>,
  origin: OrchestrationRun,
): ReadonlyArray<OrchestrationRun> => {
  const chain = [origin];
  for (let index = 0; index < chain.length; index += 1) {
    chain.push(...(continuations.get(chain[index]!.runId) ?? []));
  }
  return chain.sort((a, b) => a.ordinal - b.ordinal);
};

export const readScheduledRunChains = Effect.fn("ScheduledRunChains.read")(function* (
  sql: SqlClient.SqlClient,
  scheduledRuns: ReadonlyArray<ScheduledRunRow>,
  floor: string,
  matching: "exact" | "legacy-stats",
) {
  const threadIds = [
    ...new Set(scheduledRuns.flatMap((run) => (run.thread_id === null ? [] : [run.thread_id]))),
  ];
  const runsByThread = new Map<string, Array<OrchestrationRun>>();
  for (const chunk of Arr.chunksOf(threadIds, SQL_CHUNK)) {
    // A command or delegate wakes its parent through a server message. An async answer
    // points to the request's node. Neither case implies ownership by the previous turn.
    const rows = yield* sql<OrchestrationRunRow>`
      SELECT r.run_id, r.thread_id, r.ordinal, r.status, r.requested_at,
        json_extract(r.payload_json, '$.userMessageId') AS message_id,
        json_extract(r.payload_json, '$.automaticContinuationOfRunId') AS automatic_of,
        json_extract(r.payload_json, '$.restartContinuationOfRunId') AS restart_of,
        coalesce(json_extract(m.payload_json, '$.delegatedCompletion.parentRunId'), n.run_id) AS wake_of,
        json_extract(r.payload_json, '$.modelSelection.model') AS model
      FROM orchestration_v2_projection_runs r
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        AND m.thread_id = r.thread_id AND m.run_id = r.run_id
        AND json_extract(m.payload_json, '$.creationSource') = 'server'
      LEFT JOIN orchestration_v2_projection_runtime_requests q
        ON m.message_id GLOB 'async-answer:*'
        AND q.runtime_request_id = substr(m.message_id, length('async-answer:') + 1)
        AND q.thread_id = r.thread_id AND q.kind = 'user_input' AND q.status = 'resolved'
      LEFT JOIN orchestration_v2_projection_nodes n
        ON n.node_id = q.node_id AND n.thread_id = r.thread_id
      WHERE r.thread_id IN ${sql.in(chunk)} AND r.requested_at >= ${floor}
      ORDER BY r.thread_id, r.ordinal
    `;
    for (const row of rows) {
      const list = runsByThread.get(row.thread_id) ?? [];
      list.push(toOrchestrationRun(row));
      runsByThread.set(row.thread_id, list);
    }
  }

  const scheduledByThread = new Map<string, ScheduledRunRow[]>();
  for (const run of scheduledRuns) {
    if (run.thread_id === null) continue;
    const list = scheduledByThread.get(run.thread_id) ?? [];
    list.push(run);
    scheduledByThread.set(run.thread_id, list);
  }
  const chains = new Map<string, ReadonlyArray<OrchestrationRun>>();
  for (const [threadId, runs] of scheduledByThread) {
    const threadRuns = runsByThread.get(threadId) ?? [];
    const origins = matchOrigins(threadRuns, runs, matching === "exact");
    const continuations = continuationsOf(threadRuns, matching === "exact");
    for (const run of runs) {
      const origin = origins.get(run.run_id);
      chains.set(run.run_id, origin === undefined ? [] : chainFrom(continuations, origin));
    }
  }
  return chains;
});
