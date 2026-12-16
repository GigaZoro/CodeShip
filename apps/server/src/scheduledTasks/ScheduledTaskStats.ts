import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  ScheduledTaskError,
  type ScheduledTaskRunStats,
  type ScheduledTaskStatsInput,
  type ScheduledTaskStatsResult,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { priceTurns } from "../usage/TurnPricing.ts";
import * as UsageService from "../usage/UsageService.ts";

import {
  FAILED_STATUSES,
  ORIGIN_SLACK_MS,
  SQL_CHUNK,
  readScheduledRunChains,
  type ScheduledRunRow,
} from "./ScheduledRunChains.ts";

interface Counters {
  runs: number;
  failed: number;
  usageLimited: number;
  costUsd: number;
  unpricedRuns: number;
}

export class ScheduledTaskStats extends Context.Service<
  ScheduledTaskStats,
  {
    readonly stats: (
      input: ScheduledTaskStatsInput,
    ) => Effect.Effect<ScheduledTaskStatsResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskStats") {}

/**
 * Prices only the main agent's own turns (`turnTokenUsage`); `otherUsage` (subagents,
 * compaction) is left out. Run history keeps 90 days, the longest Usage window.
 */
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const usage = yield* UsageService.UsageService;

  const stats: ScheduledTaskStats["Service"]["stats"] = Effect.fn("ScheduledTaskStats.stats")(
    function* (input) {
      const sinceTime = DateTime.make(input.since);
      const untilTime =
        input.until === undefined ? Option.some(yield* DateTime.now) : DateTime.make(input.until);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new ScheduledTaskError({ message: "The stats window is not a valid time." });
      }
      const since = DateTime.formatIso(sinceTime.value);
      const until = DateTime.formatIso(untilTime.value);

      const read = Effect.fn("ScheduledTaskStats.read")(function* () {
        const tasks = yield* sql<{
          readonly task_id: string;
          readonly title: string;
          readonly label: string | null;
        }>`
          SELECT t.task_id, t.title, g.label
          FROM scheduled_tasks t LEFT JOIN scheduled_task_group g ON g.task_id = t.task_id
          ORDER BY t.task_id
        `;
        const scheduledRuns = yield* sql<ScheduledRunRow>`
          SELECT run_id, task_id, started_at, outcome, thread_id, prompt_message_id FROM scheduled_task_runs
          WHERE started_at >= ${since} AND started_at < ${until} AND outcome <> 'skipped'
        `;
        const floor = DateTime.formatIso(
          DateTime.subtract(sinceTime.value, { milliseconds: ORIGIN_SLACK_MS }),
        );

        const chains = yield* readScheduledRunChains(sql, scheduledRuns, floor, "legacy-stats");
        const chainRunIds = [
          ...new Set([...chains.values()].flatMap((chain) => chain.map((r) => r.runId))),
        ];

        const usageLimitedRuns = new Set<string>();
        const stoppedRuns = new Set<string>();
        for (const chunk of Arr.chunksOf(chainRunIds, SQL_CHUNK)) {
          const items = yield* sql<{
            readonly run_id: string;
            readonly type: string;
            readonly failure_class: string | null;
          }>`
            SELECT run_id, type, json_extract(payload_json, '$.failure.class') AS failure_class
            FROM orchestration_v2_projection_turn_items
            WHERE run_id IN ${sql.in(chunk)} AND type IN ('error', 'run_interrupt_request')
          `;
          for (const item of items) {
            if (item.type === "run_interrupt_request") stoppedRuns.add(item.run_id);
            else if (item.failure_class === "usage_limit") usageLimitedRuns.add(item.run_id);
          }
        }

        const attemptRun = new Map<string, string>();
        for (const chunk of Arr.chunksOf(chainRunIds, SQL_CHUNK)) {
          const attempts = yield* sql<{ readonly attempt_id: string; readonly run_id: string }>`
            SELECT attempt_id, run_id FROM orchestration_v2_projection_run_attempts
            WHERE run_id IN ${sql.in(chunk)}
          `;
          for (const attempt of attempts) attemptRun.set(attempt.attempt_id, attempt.run_id);
        }

        const chainThreadIds = [
          ...new Set(
            scheduledRuns.flatMap((run) =>
              run.thread_id !== null && (chains.get(run.run_id)?.length ?? 0) > 0
                ? [run.thread_id]
                : [],
            ),
          ),
        ];
        const turns: Array<{ readonly runId: string; readonly usageJson: string | null }> = [];
        for (const chunk of Arr.chunksOf(chainThreadIds, SQL_CHUNK)) {
          const rows = yield* sql<{
            readonly run_attempt_id: string;
            readonly usage_json: string | null;
          }>`
            SELECT run_attempt_id, json_extract(payload_json, '$.turnTokenUsage') AS usage_json
            FROM orchestration_v2_projection_provider_turns
            WHERE thread_id IN ${sql.in(chunk)} AND run_attempt_id IS NOT NULL
              AND (started_at IS NULL OR started_at >= ${floor})
          `;
          for (const row of rows) {
            const runId = attemptRun.get(row.run_attempt_id);
            if (runId !== undefined) turns.push({ runId, usageJson: row.usage_json });
          }
        }

        return { tasks, scheduledRuns, chains, usageLimitedRuns, stoppedRuns, turns };
      });

      const data = yield* read().pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new ScheduledTaskError({ message: "Could not read scheduled task run stats.", cause }),
        ),
      );

      const modelByRun = new Map<string, string | null>();
      for (const chain of data.chains.values()) {
        for (const run of chain) modelByRun.set(run.runId, run.model);
      }
      const unpricedByRun = new Set<string>();
      const costByRun = new Map<string, number>();
      const priced = yield* priceTurns(
        usage,
        data.turns.map((turn) => ({
          usageJson: turn.usageJson,
          fallbackModel: modelByRun.get(turn.runId) ?? null,
        })),
      ).pipe(
        Effect.mapError(
          (cause) => new ScheduledTaskError({ message: "Could not price scheduled runs.", cause }),
        ),
      );
      data.turns.forEach((turn, index) => {
        const result = priced[index];
        if (result === null || result === undefined) return;
        if (result.costUsd === null) unpricedByRun.add(turn.runId);
        else costByRun.set(turn.runId, (costByRun.get(turn.runId) ?? 0) + result.costUsd);
      });

      const counters = new Map<string, Counters>(
        data.tasks.map((task) => [
          task.task_id,
          { runs: 0, failed: 0, usageLimited: 0, costUsd: 0, unpricedRuns: 0 },
        ]),
      );
      for (const run of data.scheduledRuns) {
        const counter = counters.get(run.task_id);
        if (counter === undefined) continue;
        counter.runs += 1;
        if (run.outcome === "failed") {
          counter.failed += 1;
          continue;
        }
        const chain = data.chains.get(run.run_id) ?? [];
        const last = chain.at(-1);
        if (last === undefined) continue;
        const limited = chain.some((member) => data.usageLimitedRuns.has(member.runId));
        if (limited) counter.usageLimited += 1;
        else if (FAILED_STATUSES.has(last.status) && !data.stoppedRuns.has(last.runId)) {
          counter.failed += 1;
        }
        counter.costUsd += chain.reduce(
          (sum, member) => sum + (costByRun.get(member.runId) ?? 0),
          0,
        );
        if (chain.some((member) => unpricedByRun.has(member.runId))) counter.unpricedRuns += 1;
      }

      return {
        tasks: data.tasks.map((task): ScheduledTaskRunStats => ({
          id: ScheduledTaskId.make(task.task_id),
          title: task.title,
          group: task.label,
          ...counters.get(task.task_id)!,
        })),
      };
    },
  );

  return ScheduledTaskStats.of({ stats });
});

export const layer = Layer.effect(ScheduledTaskStats, make);
