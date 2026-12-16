import { SCHEDULED_TASK_OUTCOME_LIMIT, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  FAILED_STATUSES,
  readScheduledRunChains,
  type ScheduledRunRow,
} from "./ScheduledRunChains.ts";

interface TaskRow {
  readonly task_id: string;
  readonly last_run_id?: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
}

interface Occurrence extends ScheduledRunRow {
  readonly reported_outcome: string | null;
}

type Health = Pick<ScheduledTask, "runSummary" | "lastActualRunFailed">;

// Dispatch is the scheduler's deduplication receipt. Derive work without rewriting that receipt
// or inferring success from a different prompt in a reused chat.
function workOutcome(
  occurrence: Occurrence,
  chain: ReadonlyArray<{ readonly status: string }>,
  taskFailed: boolean,
) {
  if (occurrence.outcome !== "succeeded") return occurrence.outcome;
  const last = chain.at(-1);
  if (
    occurrence.reported_outcome === "incomplete" ||
    (last && (FAILED_STATUSES.has(last.status) || last.status === "rolled_back"))
  )
    return "failed";
  if (taskFailed && chain.length <= 1) return "failed";
  if (!last) return "unknown";
  if (last.status !== "completed") return "running";
  if (occurrence.reported_outcome === "no_work") return "no_work";
  return occurrence.reported_outcome === "completed" ? "completed" : "unknown";
}

export const readScheduledRunHealth = Effect.fn("ScheduledRunHealth.read")(function* (
  sql: SqlClient.SqlClient,
  tasks: ReadonlyArray<TaskRow>,
  heldError: string,
) {
  // Keep the recent reports separate from the strip so skips cannot push them out.
  // Bound both per task before loading chat histories on each subscription refresh.
  const occurrences = yield* sql<Occurrence>`
    WITH selected AS (
      SELECT r.run_id FROM scheduled_tasks t JOIN scheduled_task_runs r
        ON r.run_id IN (SELECT run_id FROM scheduled_task_runs WHERE task_id = t.task_id
          ORDER BY started_at DESC, run_id DESC LIMIT ${SCHEDULED_TASK_OUTCOME_LIMIT})
      UNION ALL SELECT last_run_id FROM scheduled_tasks
      UNION ALL SELECT (SELECT run_id FROM scheduled_task_runs
        WHERE task_id = t.task_id AND outcome = 'succeeded'
        ORDER BY started_at DESC, run_id DESC LIMIT 1) FROM scheduled_tasks t
      UNION ALL SELECT r.run_id FROM scheduled_tasks t JOIN scheduled_task_runs r
        ON r.run_id IN (SELECT run_id FROM scheduled_task_runs
          WHERE task_id = t.task_id AND outcome = 'succeeded' AND reported_outcome = 'completed'
            AND thread_id IS NOT NULL
          ORDER BY started_at DESC, run_id DESC LIMIT ${SCHEDULED_TASK_OUTCOME_LIMIT})
    )
    SELECT run_id, task_id, started_at, outcome, thread_id, prompt_message_id, reported_outcome
    FROM scheduled_task_runs WHERE run_id IN (SELECT run_id FROM selected)
    ORDER BY started_at DESC, run_id DESC
  `;
  const dispatched = occurrences.filter(
    (row) => row.outcome === "succeeded" && row.thread_id != null,
  );
  const chains = yield* readScheduledRunChains(sql, dispatched, "", "exact");
  const byTask = Map.groupBy(occurrences, (row) => row.task_id);
  const health = new Map<string, Health>();
  for (const task of tasks) {
    const rows = byTask.get(task.task_id) ?? [];
    let lastWorkedAt: string | null = null;
    let lastActualRunFailed =
      task.last_run_status === "failed" && task.last_run_error !== heldError;
    const outcomes: string[] = [];
    for (const row of rows) {
      const latest = row.run_id === task.last_run_id;
      const outcome = workOutcome(row, chains.get(row.run_id) ?? [], latest && lastActualRunFailed);
      if (latest && row.outcome !== "skipped") lastActualRunFailed = outcome === "failed";
      if (outcome === "completed") lastWorkedAt ??= row.started_at;
      if (outcomes.length < SCHEDULED_TASK_OUTCOME_LIMIT) outcomes.push(outcome);
    }
    health.set(task.task_id, {
      lastActualRunFailed,
      runSummary: {
        latestAt: rows[0]?.started_at ?? null,
        lastSucceededAt: rows.find((row) => row.outcome === "succeeded")?.started_at ?? null,
        lastWorkedAt,
        outcomes,
      },
    });
  }
  return health;
});
