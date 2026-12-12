import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { recordFixClaim, recordScheduledReceipt } from "./contracts.ts";
import { requiredOperation } from "./requiredOperation.ts";

it("requires a terminal repository gate or an explicit marker", () => {
  expect(requiredOperation("vp test run broken.test.ts")).toBeNull();
  expect(requiredOperation("echo 'T3_REQUIRED_OPERATION=delivery'")).toBeNull();
  expect(requiredOperation("T3_REQUIRED_OPERATION=migration node migrate.mjs")).toBe("migration");
  expect(requiredOperation("node .github/scripts/landing-turn.cjs land")).toBe("landing");
  expect(requiredOperation("node .github/scripts/landing-turn.cjs land-rebased --head sha")).toBe(
    "landing",
  );
  expect(requiredOperation('pnpm exec node "path with spaces/landing-turn.cjs" land --local')).toBe(
    "landing",
  );
  expect(requiredOperation("node .github/scripts/landing-turn.cjs push sha")).toBe(
    "repository_gate",
  );
  expect(requiredOperation('vp run check:changed; echo "landing-turn.cjs land"')).toBe(
    "repository_gate",
  );
  expect(requiredOperation('echo "node landing-turn.cjs land"')).toBeNull();
  expect(requiredOperation("cat landing-turn.cjs land")).toBeNull();
  expect(requiredOperation("vp run check:changed")).toBe("repository_gate");
});

it.effect("joins reports and proof to their own occurrence or fix chat", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE failure_events(attempt_id PRIMARY KEY,producer,stage,class,code,occurred_at,evidence)`;
    yield* sql`CREATE TABLE monitoring_fix_chats(thread_id PRIMARY KEY,started_at)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id PRIMARY KEY,payload_json)`;
    yield* sql`CREATE TABLE command_runs(thread_id,ended_at,command,status,exit_code)`;
    yield* sql`CREATE TABLE scheduled_task_runs(run_id PRIMARY KEY,thread_id,outcome,reported_outcome,prompt_message_id)`;
    for (let n = 0; n < 10; n++) {
      const threadId = "chat" + n;
      const runId = "run" + n + ":scheduled";
      yield* sql`INSERT INTO scheduled_task_runs VALUES(${runId},${threadId},'succeeded',${n % 2 === 0 ? null : "completed"},NULL)`;
      yield* recordScheduledReceipt(
        sql,
        "scheduled-task-message:" + runId,
        threadId,
        "2026-12-02",
        { timedOut: false, resultRun: { status: "completed" } },
      );
      yield* sql`INSERT INTO monitoring_fix_chats VALUES(${threadId},'2026-12-01')`;
      if (n % 2 !== 0)
        yield* sql`INSERT INTO command_runs VALUES(${threadId},'2026-12-02','vp test run','exited',0)`;
      yield* recordFixClaim(
        sql,
        { id: "msg" + n, threadId, text: "Fixed the reported defect." },
        "2026-12-02",
      );
    }
    yield* sql`INSERT INTO scheduled_task_runs VALUES('background','task','succeeded',NULL,NULL)`;
    yield* recordScheduledReceipt(sql, "scheduled-task-message:background", "task", "2026-12-02", {
      timedOut: true,
    });
    yield* sql`UPDATE scheduled_task_runs SET reported_outcome='completed' WHERE run_id='background'`;
    yield* recordScheduledReceipt(sql, "scheduled-task-message:background", "task", "2026-12-03", {
      timedOut: false,
      resultRun: { status: "completed" },
    });
    const rows = yield* sql<{
      code: string;
      n: number;
    }>`SELECT code,count(*) n FROM failure_events GROUP BY code ORDER BY code`;
    expect(rows).toEqual([
      { code: "missing_run_receipt", n: 5 },
      { code: "unverified_fix", n: 5 },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
