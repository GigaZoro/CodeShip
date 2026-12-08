import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { runMigrations } from "../persistence/Migrations.ts";
import * as AutoDecisionRecord from "./AutoDecisionRecord.ts";
import * as DemandBudget from "./DemandBudget.ts";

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

/** One run with one attempt and a provider turn per entry of `tokens`. */
const seedRun = Effect.fn("seedRun")(function* (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly demandId: string;
  readonly tokens: ReadonlyArray<number>;
  readonly status?: string;
  readonly requestedAt?: string;
  readonly ordinal?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${input.runId}, ${input.threadId}, ${input.ordinal ?? 1}, 'codex',
      ${input.status ?? "completed"}, ${input.requestedAt ?? RECENT},
      ${JSON.stringify({ demandId: input.demandId })})`;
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
    readonly class: string;
    readonly used_tokens: number;
    readonly turns: number;
    readonly children: number;
    readonly first_at: string;
    readonly tripped_at: string | null;
  }>`SELECT class, used_tokens, turns, children, first_at, tripped_at FROM demand_budget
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
      yield* seedThread("parent", "{}");
      yield* seedThread("child", JSON.stringify({ launchedFrom: { threadId: "parent" } }));
      yield* seedRun({
        runId: "r1",
        threadId: "parent",
        demandId: "d",
        tokens: [10, 20],
        requestedAt: OLD,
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

  it.effect("classes a demand by the thread of its earliest run", () =>
    Effect.gen(function* () {
      yield* migrated;
      yield* seedThread("scheduled", JSON.stringify({ scheduledTaskId: "task" }));
      yield* seedThread("delegated", JSON.stringify({ launchedFrom: { threadId: "scheduled" } }));
      yield* seedThread("interactive", "{}");
      yield* seedRun({
        runId: "s1",
        threadId: "scheduled",
        demandId: "a",
        tokens: [1],
        requestedAt: OLD,
      });
      yield* seedRun({ runId: "s2", threadId: "delegated", demandId: "a", tokens: [1] });
      yield* seedRun({
        runId: "d1",
        threadId: "delegated",
        demandId: "b",
        tokens: [1],
        ordinal: 2,
      });
      yield* seedRun({ runId: "i1", threadId: "interactive", demandId: "c", tokens: [1] });
      yield* observe("s2", "delegated", "a");
      yield* observe("d1", "delegated", "b");
      yield* observe("i1", "interactive", "c");
      assert.deepEqual(
        (yield* budgetRows).map((row) => row.class),
        ["scheduled", "delegated", "interactive"],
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
      // Upstream's indexes (migrations 65 and 84) still extract without json_valid.
      yield* sql`DROP INDEX orchestration_v2_provider_turns_codex_native_id_idx`;
      yield* sql`DROP INDEX orchestration_v2_projection_runs_last_executed_idx`;
      yield* seedThread("thread", BROKEN);
      yield* seedRun({ runId: "r", threadId: "thread", demandId: "d", tokens: [7] });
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
});
