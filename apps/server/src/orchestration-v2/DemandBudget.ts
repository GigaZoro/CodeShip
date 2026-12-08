import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { forkParked } from "../serverActivation.ts";
import { AutoDecisionRecord } from "./AutoDecisionRecord.ts";
import * as EventSink from "./EventSink.ts";

type DemandClass = "scheduled" | "delegated" | "interactive";

interface DemandMetrics {
  readonly tokens: number;
  readonly turns: number;
  readonly children: number;
}

type DemandMetric = keyof DemandMetrics;

// The rule evaluated offline on real demands against their top-10% spenders.
const ENVELOPE_QUANTILES: Readonly<Record<DemandMetric, number>> = {
  tokens: 0.92,
  turns: 0.99,
  children: 0.99,
};
const HISTORY_LIMIT = 500;
const HISTORY_MINIMUM = 50;
/** A demand untouched this long counts as finished. */
const FINISHED_AFTER = Duration.hours(6);
const ENVELOPE_TTL_NANOS = Duration.toNanosUnsafe(Duration.hours(1));
const WORKER_QUEUE_CAPACITY = 256;

// Matches RunMetrics.ts: rolled_back rewrites already-finished runs and is not a new outcome.
const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

// The demand filter and the provider-turn WHERE repeat their partial indexes exactly.
export const DEMAND_TOTALS_SQL = `
  WITH demand_runs AS MATERIALIZED (
    SELECT run_id, thread_id, requested_at,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.userMessageId') END AS user_message_id
    FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_demand_runs_idx
    WHERE status != 'queued'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.demandId') END = ?
  ),
  spend AS (
    SELECT COUNT(*) AS turns,
      COALESCE(SUM(json_extract(t.payload_json, '$.tokenUsage.usedTokens')), 0) AS tokens
    FROM demand_runs r
    CROSS JOIN orchestration_v2_projection_run_attempts a ON a.run_id = r.run_id
    CROSS JOIN orchestration_v2_projection_provider_turns t
      INDEXED BY orchestration_v2_projection_provider_turns_answered_attempt_idx
      ON t.run_attempt_id = a.attempt_id
    WHERE json_valid(t.payload_json) AND json_extract(t.payload_json, '$.tokenUsage') IS NOT NULL
  ),
  root AS (
    SELECT thread_id, user_message_id FROM demand_runs ORDER BY requested_at, run_id LIMIT 1
  )
  SELECT spend.tokens, spend.turns,
    (SELECT COUNT(DISTINCT thread_id) - 1 FROM demand_runs) AS children,
    (SELECT MIN(requested_at) FROM demand_runs) AS first_at,
    CASE
      WHEN CASE WHEN json_valid(message.payload_json)
        THEN json_extract(message.payload_json, '$.scheduledTaskId') END IS NOT NULL THEN 'scheduled'
      WHEN CASE WHEN json_valid(message.payload_json)
        THEN json_extract(message.payload_json, '$.senderThreadId') END IS NOT NULL
        OR CASE WHEN json_valid(message.payload_json)
          THEN json_extract(message.payload_json, '$.linkedSender') END IS NOT NULL
        OR CASE WHEN json_valid(message.payload_json)
          THEN json_extract(message.payload_json, '$.createdBy') END = 'agent' THEN 'delegated'
      WHEN CASE WHEN json_valid(message.payload_json)
        THEN json_extract(message.payload_json, '$.createdBy') END = 'user' THEN 'interactive'
      WHEN CASE WHEN json_valid(thread.payload_json)
        THEN json_extract(thread.payload_json, '$.delegatedFrom') END IS NOT NULL
        OR CASE WHEN json_valid(thread.payload_json)
          THEN json_extract(thread.payload_json, '$.launchedFrom.threadId') END IS NOT NULL
        OR CASE WHEN json_valid(thread.payload_json)
          THEN json_extract(thread.payload_json, '$.lineage.relationshipToParent') END = 'subagent'
        OR CASE WHEN json_valid(thread.payload_json)
          THEN json_extract(thread.payload_json, '$.workflowRun') END IS NOT NULL THEN 'delegated'
      ELSE 'interactive'
    END AS class
  FROM root
  CROSS JOIN spend
  LEFT JOIN orchestration_v2_projection_messages message ON message.message_id = root.user_message_id
  LEFT JOIN orchestration_v2_projection_threads thread ON thread.thread_id = root.thread_id
`;

type RunIdentity = Pick<OrchestrationV2Run, "id" | "threadId" | "demandId">;

/** Nearest-rank quantile of an unsorted, non-empty list. */
function quantile(values: ReadonlyArray<number>, p: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

export class DemandBudget extends Context.Service<
  DemandBudget,
  {
    /** Log-only: records a demand that outgrew its class envelope. Never fails. */
    readonly observeRunEnded: (run: RunIdentity) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DemandBudget") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const decisions = yield* AutoDecisionRecord;
  const envelopes = new Map<
    DemandClass,
    { readonly readAtNanos: bigint; readonly envelope: DemandMetrics | undefined }
  >();

  const classEnvelope = Effect.fn("DemandBudget.classEnvelope")(function* (
    demandClass: DemandClass,
    demandId: string,
  ) {
    const nowNanos = yield* Clock.monotonicTimeNanos;
    const cached = envelopes.get(demandClass);
    if (cached !== undefined && nowNanos - cached.readAtNanos < ENVELOPE_TTL_NANOS) {
      return cached.envelope;
    }
    const finishedBefore = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, FINISHED_AFTER),
    );
    const history = yield* sql<DemandMetrics>`
      SELECT used_tokens AS tokens, turns, children FROM demand_budget
      WHERE class = ${demandClass} AND updated_at < ${finishedBefore} AND demand_id != ${demandId}
      ORDER BY updated_at DESC
      LIMIT ${HISTORY_LIMIT}`;
    const at = (metric: DemandMetric) =>
      quantile(
        history.map((row) => row[metric]),
        ENVELOPE_QUANTILES[metric],
      );
    const envelope =
      history.length < HISTORY_MINIMUM
        ? undefined
        : { tokens: at("tokens"), turns: at("turns"), children: at("children") };
    envelopes.set(demandClass, { readAtNanos: nowNanos, envelope });
    return envelope;
  });

  const observeRunEnded: DemandBudget["Service"]["observeRunEnded"] = Effect.fn(
    "DemandBudget.observeRunEnded",
  )(
    function* (run: RunIdentity) {
      const demandId = run.demandId;
      if (demandId === undefined || demandId === null) return;
      const [totals] = yield* sql.unsafe<
        DemandMetrics & { readonly class: DemandClass; readonly first_at: string }
      >(DEMAND_TOTALS_SQL, [demandId]);
      if (totals === undefined) return;
      const { tokens, turns, children } = totals;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO demand_budget (demand_id, class, used_tokens, turns, children, first_at, updated_at)
        VALUES (${demandId}, ${totals.class}, ${tokens}, ${turns}, ${children}, ${totals.first_at}, ${now})
        ON CONFLICT (demand_id) DO UPDATE SET class = excluded.class,
          used_tokens = excluded.used_tokens, turns = excluded.turns, children = excluded.children,
          updated_at = excluded.updated_at`;
      const envelope = yield* classEnvelope(totals.class, demandId);
      if (envelope === undefined) return;
      const used: DemandMetrics = { tokens, turns, children };
      const exceeded = (["tokens", "turns", "children"] as const).filter(
        (metric) => used[metric] > envelope[metric],
      );
      if (exceeded.length === 0) return;
      // One conditional write, so runs of one demand ending together record it once.
      const tripped = yield* sql`
        UPDATE demand_budget SET tripped_at = ${now}
        WHERE demand_id = ${demandId} AND tripped_at IS NULL
        RETURNING id`;
      if (tripped.length === 0) return;
      yield* decisions.record({
        kind: "budget_envelope",
        threadId: run.threadId,
        runId: run.id,
        demandId,
        detail: { class: totals.class, ...used, envelope, exceeded },
      });
    },
    Effect.ignoreCause({ log: true }),
  );

  return DemandBudget.of({ observeRunEnded });
});

export const layer = Layer.effect(DemandBudget, make);

/**
 * Observes every live terminal `run.updated` across all settlement paths (run execution,
 * pre-start failures, restart recovery) without blocking EventSink publication or SQLite writers.
 */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const budget = yield* DemandBudget;
    const afterSequence = yield* sink.latestSequence().pipe(Effect.orDie);
    const pending = yield* Queue.dropping<RunIdentity>(WORKER_QUEUE_CAPACITY);
    yield* forkParked(
      Queue.take(pending).pipe(
        Effect.flatMap((run) => budget.observeRunEnded(run).pipe(NodeSqliteClient.inBackground)),
        Effect.forever,
      ),
    );
    yield* forkParked(
      sink.stream({ afterSequence }).pipe(
        Stream.runForEachArray((events) =>
          Effect.forEach(
            events,
            ({ event }) => {
              if (event.type !== "run.updated" || !TERMINAL_RUN_STATUSES.has(event.payload.status))
                return Effect.void;
              return Queue.offer(pending, event.payload).pipe(Effect.asVoid);
            },
            { discard: true },
          ),
        ),
      ),
    );
  }),
);
