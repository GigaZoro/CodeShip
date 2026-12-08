import { assert, describe, it } from "@effect/vitest";
import { EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { runMigrations } from "../persistence/Migrations.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";
import * as DemandBudget from "./DemandBudget.ts";
import * as EventSink from "./EventSink.ts";

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const OLD = "2026-11-19T00:00:00.000Z";
const RECENT = "2026-11-20T11:00:00.000Z";
const BROKEN = "{broken";

const layerTest = DemandBudget.layer.pipe(
  Layer.provide(AutoDecisionRecord.layer),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const migrated = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  yield* runMigrations();
  return yield* SqlClient.SqlClient;
});

const seedThread = Effect.fn("seedThread")(function* (threadId: string, payload: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json)
    VALUES (${threadId}, 'project', 't', 'codex', 'full-access', 'default', ${OLD}, ${OLD}, ${payload})`;
});

const seedMessage = Effect.fn("seedMessage")(function* (
  messageId: string,
  threadId: string,
  payload: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${messageId}, ${threadId}, NULL, NULL, 'user', 0, ${OLD}, ${OLD}, ${payload})`;
});

/** One run with one attempt and a provider turn per entry of `tokens`. */
const seedRun = Effect.fn("seedRun")(function* (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly demandId: string;
  readonly tokens: ReadonlyArray<number>;
  readonly status?: string;
  readonly requestedAt?: string;
  readonly ordinal?: number;
  readonly userMessageId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const runPayload = {
    demandId: input.demandId,
    ...(input.userMessageId !== undefined ? { userMessageId: input.userMessageId } : {}),
  };
  yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${input.runId}, ${input.threadId}, ${input.ordinal ?? 1}, 'codex',
      ${input.status ?? "completed"}, ${input.requestedAt ?? RECENT},
      ${JSON.stringify(runPayload)})`;
  const attemptId = `attempt:${input.runId}`;
  yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (
      attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
      provider_thread_id, provider_instance_id, status, payload_json)
    VALUES (${attemptId}, ${input.threadId}, ${input.runId}, 1, 'node', 'codex', 'pt', 'codex',
      'completed', '{}')`;
  for (const [index, usedTokens] of input.tokens.entries()) {
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (
        provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
        status, payload_json)
      VALUES (${`turn:${input.runId}:${index}`}, ${input.threadId}, ${attemptId}, 'node', ${attemptId},
        ${index + 1}, 'completed', ${JSON.stringify({ tokenUsage: { usedTokens } })})`;
  }
});

/** `count` finished demands whose metrics run 1..count, so quantiles are easy to read. */
const seedHistory = Effect.fn("seedHistory")(function* (
  count: number,
  demandClass = "interactive",
  updatedAt = OLD,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO demand_budget (demand_id, class, used_tokens, turns, children, first_at, updated_at)
    SELECT ${`history:${demandClass}:${updatedAt}:`} || i, ${demandClass}, i, i, i, ${updatedAt},
      ${updatedAt} FROM n`;
});

const observe = Effect.fn("observe")(function* (runId: string, threadId: string, demandId: string) {
  const budget = yield* DemandBudget.DemandBudget;
  yield* budget.observeRunEnded({
    id: RunId.make(runId),
    threadId: ThreadId.make(threadId),
    demandId,
  });
});

const budgetRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly demand_id: string;
    readonly class: string;
    readonly used_tokens: number;
    readonly turns: number;
    readonly children: number;
    readonly first_at: string;
    readonly tripped_at: string | null;
  }>`SELECT demand_id, class, used_tokens, turns, children, first_at, tripped_at FROM demand_budget
    WHERE demand_id NOT LIKE 'history:%' ORDER BY demand_id`;
});

const events = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly kind: string; readonly detail_json: string }>`
    SELECT kind, detail_json FROM auto_decision_events ORDER BY id`;
  return rows.map((row) => ({ kind: row.kind, detail: JSON.parse(row.detail_json) }));
});

describe("DemandBudget", () => {
  it.effect("totals a demand across its parent and child threads", () =>
    Effect.gen(function* () {
      yield* migrated;
      yield* seedThread("parent", JSON.stringify({ lineage: { parentThreadId: null } }));
      yield* seedThread(
        "child",
        JSON.stringify({ lineage: { parentThreadId: "parent", relationshipToParent: "subagent" } }),
      );
      yield* seedMessage("m1", "parent", JSON.stringify({ createdBy: "user" }));
      yield* seedRun({
        runId: "r1",
        threadId: "parent",
        demandId: "d",
        tokens: [10, 20],
        requestedAt: OLD,
        userMessageId: "m1",
      });
      yield* seedRun({ runId: "r2", threadId: "child", demandId: "d", tokens: [5] });
      yield* seedRun({ runId: "r3", threadId: "child", demandId: "d", tokens: [], ordinal: 2 });
      yield* seedRun({
        runId: "queued",
        threadId: "other",
        demandId: "d",
        tokens: [1000],
        status: "queued",
      });
      yield* seedRun({
        runId: "unrelated",
        threadId: "parent",
        demandId: "x",
        tokens: [1000],
        ordinal: 2,
      });
      yield* observe("r2", "child", "d");
      assert.deepEqual(yield* budgetRows, [
        {
          demand_id: "d",
          class: "interactive",
          used_tokens: 35,
          turns: 3,
          children: 1,
          first_at: OLD,
          tripped_at: null,
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "classes a demand from its root message (scheduledTaskId, agent/user) with thread-origin fallback",
    () =>
      Effect.gen(function* () {
        yield* migrated;
        // Real OrchestrationV2AppThread payloads carry no scheduledTaskId; scheduledTaskId lives on the message.
        yield* seedThread(
          "launched",
          JSON.stringify({
            lineage: { parentThreadId: null },
            launchedFrom: { threadId: "caller" },
          }),
        );
        yield* seedThread(
          "remote-delegated",
          JSON.stringify({
            lineage: { parentThreadId: null },
            delegatedFrom: { environmentId: "env-a", threadId: "t-a", taskId: "task-a" },
          }),
        );
        yield* seedThread(
          "subagent",
          JSON.stringify({
            lineage: { parentThreadId: "launched", relationshipToParent: "subagent" },
          }),
        );
        yield* seedThread(
          "workflow",
          JSON.stringify({
            lineage: { parentThreadId: null },
            workflowRun: { workflowId: "wf-1" },
          }),
        );
        yield* seedThread("plain", JSON.stringify({ lineage: { parentThreadId: null } }));

        // Scheduled message even inside a launched thread classifies as scheduled.
        yield* seedMessage(
          "m-sched",
          "launched",
          JSON.stringify({ createdBy: "agent", scheduledTaskId: "sched-1" }),
        );
        // Agent-sent message in a plain thread classifies as delegated.
        yield* seedMessage(
          "m-agent",
          "plain",
          JSON.stringify({ createdBy: "agent", senderThreadId: "other" }),
        );
        // Human follow-up message in a previously launched thread classifies as interactive.
        yield* seedMessage("m-user", "launched", JSON.stringify({ createdBy: "user" }));

        yield* seedRun({
          runId: "r-sched-1",
          threadId: "launched",
          demandId: "a-sched",
          tokens: [1],
          requestedAt: OLD,
          userMessageId: "m-sched",
        });
        yield* seedRun({
          runId: "r-sched-2",
          threadId: "subagent",
          demandId: "a-sched",
          tokens: [1],
        });
        yield* seedRun({
          runId: "r-agent",
          threadId: "plain",
          demandId: "b-agent-msg",
          tokens: [1],
          userMessageId: "m-agent",
        });
        yield* seedRun({
          runId: "r-user-in-launched",
          threadId: "launched",
          demandId: "c-user-in-launched",
          tokens: [1],
          ordinal: 2,
          userMessageId: "m-user",
        });
        // No root message row -> falls back to thread origin fields.
        yield* seedRun({
          runId: "r-remote",
          threadId: "remote-delegated",
          demandId: "d-remote-fallback",
          tokens: [1],
        });
        yield* seedRun({
          runId: "r-subagent",
          threadId: "subagent",
          demandId: "e-subagent-fallback",
          tokens: [1],
          ordinal: 2,
        });
        yield* seedRun({
          runId: "r-workflow",
          threadId: "workflow",
          demandId: "f-workflow-fallback",
          tokens: [1],
        });
        yield* seedRun({
          runId: "r-plain",
          threadId: "plain",
          demandId: "g-plain-fallback",
          tokens: [1],
          ordinal: 2,
        });

        for (const [runId, threadId, demandId] of [
          ["r-sched-2", "subagent", "a-sched"],
          ["r-agent", "plain", "b-agent-msg"],
          ["r-user-in-launched", "launched", "c-user-in-launched"],
          ["r-remote", "remote-delegated", "d-remote-fallback"],
          ["r-subagent", "subagent", "e-subagent-fallback"],
          ["r-workflow", "workflow", "f-workflow-fallback"],
          ["r-plain", "plain", "g-plain-fallback"],
        ] as const) {
          yield* observe(runId, threadId, demandId);
        }

        assert.deepEqual(
          (yield* budgetRows).map((row) => [row.demand_id, row.class]),
          [
            ["a-sched", "scheduled"],
            ["b-agent-msg", "delegated"],
            ["c-user-in-launched", "interactive"],
            ["d-remote-fallback", "delegated"],
            ["e-subagent-fallback", "delegated"],
            ["f-workflow-fallback", "delegated"],
            ["g-plain-fallback", "interactive"],
          ],
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("has no envelope under 50 finished demands of the class", () =>
    Effect.gen(function* () {
      yield* migrated;
      yield* seedHistory(49);
      // Neither another class nor a demand touched in the last 6 hours counts as history.
      yield* seedHistory(60, "scheduled");
      yield* seedHistory(60, "interactive", RECENT);
      yield* seedThread("thread", "{}");
      yield* seedRun({ runId: "r", threadId: "thread", demandId: "d", tokens: [1_000_000] });
      yield* observe("r", "thread", "d");
      assert.deepEqual(yield* events, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("trips once per demand when tokens exceed the class p92", () =>
    Effect.gen(function* () {
      yield* migrated;
      // 100 demands of 1..100: nearest-rank p92 is 93, p99 is 100.
      yield* seedHistory(100);
      yield* seedThread("thread", "{}");
      yield* seedRun({ runId: "r1", threadId: "thread", demandId: "d", tokens: [93] });
      yield* observe("r1", "thread", "d");
      assert.deepEqual(yield* events, []);
      yield* seedRun({ runId: "r2", threadId: "thread", demandId: "d", tokens: [1], ordinal: 2 });
      yield* observe("r2", "thread", "d");
      yield* observe("r2", "thread", "d");
      assert.deepEqual(yield* events, [
        {
          kind: "budget_envelope",
          detail: {
            class: "interactive",
            tokens: 94,
            turns: 2,
            children: 0,
            envelope: { tokens: 93, turns: 100, children: 100 },
            exceeded: ["tokens"],
          },
        },
      ]);
      assert.isNotNull((yield* budgetRows)[0]?.tripped_at);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { metric: "turns", at: 100, over: 101 },
    { metric: "children", at: 100, over: 101 },
  ])("trips on $metric only above the class p99", ({ metric, at, over }) =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      yield* seedHistory(100);
      yield* sql`UPDATE demand_budget SET used_tokens = 1000000`;
      const seed = Effect.fn("seed")(function* (demandId: string, size: number) {
        if (metric === "turns") {
          yield* seedThread(demandId, "{}");
          yield* seedRun({
            runId: demandId,
            threadId: demandId,
            demandId,
            tokens: Array.from({ length: size }, () => 0),
          });
        } else {
          for (let index = 0; index <= size; index++) {
            const threadId = `${demandId}:${index}`;
            yield* seedThread(threadId, "{}");
            yield* seedRun({ runId: threadId, threadId, demandId, tokens: [] });
          }
        }
        yield* observe(demandId, demandId, demandId);
      });
      yield* seed("at", at);
      assert.deepEqual(yield* events, []);
      yield* seed("over", over);
      assert.deepEqual(
        (yield* events).map((event) => event.detail.exceeded),
        [[metric]],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reuses a class envelope for an hour", () =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      yield* seedHistory(100);
      yield* seedThread("thread", "{}");
      yield* seedRun({ runId: "r1", threadId: "thread", demandId: "a", tokens: [1] });
      yield* observe("r1", "thread", "a");
      yield* sql`UPDATE demand_budget SET used_tokens = 1000 WHERE demand_id LIKE 'history:%'`;
      yield* seedRun({ runId: "r2", threadId: "thread", demandId: "b", tokens: [500], ordinal: 2 });
      yield* observe("r2", "thread", "b");
      assert.equal((yield* events).length, 1);
      yield* TestClock.adjust("1 hour");
      yield* seedRun({ runId: "r3", threadId: "thread", demandId: "c", tokens: [500], ordinal: 3 });
      yield* observe("r3", "thread", "c");
      assert.equal((yield* events).length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps malformed payloads writable and the totals readable", () =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      // Upstream's indexes and message-search trigger still extract without json_valid.
      yield* sql`DROP INDEX orchestration_v2_provider_turns_codex_native_id_idx`;
      yield* sql`DROP INDEX orchestration_v2_projection_runs_last_executed_idx`;
      yield* sql`DROP INDEX orchestration_v2_projection_messages_deferred_command_idx`;
      yield* sql`DROP INDEX orchestration_v2_projection_messages_delegated_task_idx`;
      yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
      yield* seedThread("thread", BROKEN);
      yield* seedMessage("m-broken", "thread", BROKEN);
      yield* seedRun({
        runId: "r",
        threadId: "thread",
        demandId: "d",
        tokens: [7],
        userMessageId: "m-broken",
      });
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('broken', 'thread', 2, 'codex', 'completed', ${OLD}, ${BROKEN})`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal,
          status, payload_json)
        VALUES ('broken', 'thread', 'pt', 'node', 'attempt:r', 9, 'completed', ${BROKEN})`;
      yield* observe("r", "thread", "d");
      const [row] = yield* budgetRows;
      assert.deepEqual([row?.class, row?.used_tokens, row?.turns], ["interactive", 7, 1]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("looks a demand up by index", () =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${DemandBudget.DEMAND_TOTALS_SQL}`,
        ["d"],
      );
      const details = plan.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_runs_demand_runs_idx", details);
      assert.include(
        details,
        "orchestration_v2_projection_provider_turns_answered_attempt_idx",
        details,
      );
      assert.notInclude(details, "SCAN t", details);
      assert.notInclude(details, "SCAN message", details);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps only the newest 8192 demands", () =>
    Effect.gen(function* () {
      const sql = yield* migrated;
      yield* seedHistory(9000);
      const [count] = yield* sql<{
        readonly total: number;
      }>`SELECT COUNT(*) AS total FROM demand_budget`;
      assert.equal(count?.total, 8192);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never fails the caller when its tables are missing", () =>
    observe("r", "thread", "d").pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "layerWorker observes every live terminal run status and ignores non-terminal or rolled_back runs",
    () =>
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        const observed = yield* Ref.make<ReadonlyArray<string>>([]);
        const done = yield* Deferred.make<void>();
        const makeRunEvent = (
          sequence: number,
          runId: string,
          status: OrchestrationV2Run["status"],
        ): OrchestrationV2StoredEvent => ({
          sequence,
          commandId: null,
          event: {
            id: EventId.make(`evt:${sequence}`),
            type: "run.updated",
            threadId: ThreadId.make("t"),
            runId: RunId.make(runId),
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: {
              id: RunId.make(runId),
              threadId: ThreadId.make("t"),
              userMessageId: MessageId.make("m"),
              status,
              demandId: `d:${runId}`,
            } as OrchestrationV2Run,
          },
        });

        const layerWorkerTest = DemandBudget.layerWorker.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(EventSink.EventSinkV2)({
                latestSequence: () => Effect.succeed(10),
                stream: () => Stream.fromQueue(eventQueue),
              }),
              Layer.succeed(DemandBudget.DemandBudget, {
                observeRunEnded: (run) =>
                  Ref.updateAndGet(observed, (list) => [...list, run.id]).pipe(
                    Effect.flatMap((list) =>
                      list.length === 4
                        ? Deferred.succeed(done, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                  ),
              }),
            ),
          ),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(layerWorkerTest);
            for (const item of [
              makeRunEvent(11, "r-running", "running"),
              makeRunEvent(12, "r-rolled", "rolled_back"),
              makeRunEvent(13, "r-completed", "completed"),
              makeRunEvent(14, "r-failed", "failed"),
              makeRunEvent(15, "r-cancelled", "cancelled"),
              makeRunEvent(16, "r-interrupted", "interrupted"),
            ]) {
              yield* Queue.offer(eventQueue, item);
            }
            yield* Deferred.await(done);
          }),
        );

        assert.deepEqual(yield* Ref.get(observed), [
          "r-completed",
          "r-failed",
          "r-cancelled",
          "r-interrupted",
        ]);
      }),
  );
});
