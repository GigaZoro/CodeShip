// @effect-diagnostics nodeBuiltinImport:off -- Exercises native SQLite query plans and StatementSync stats directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import { codeShipMigrationManifest, runMigrations } from "../persistence/Migrations.ts";
import { captureAudit, checkCapture } from "./captureCheck.ts";
import { captureSubagents } from "./ledger.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 exposes StatementSync.stat; @types/node 24 does not declare it yet.
    stat(counter: "fullscanStep" | "sort" | "vmStep"): number;
  }
}

const AT = "2026-12-02T10:00:00.000Z";
const NOW = Date.parse("2026-12-02T10:10:00.000Z");
const BROKEN = "{broken";

function explainPlan(db: NodeSqlite.DatabaseSync, sql: string) {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((row) => String(row.detail));
}

function tableCursorColumnReads(db: NodeSqlite.DatabaseSync, sql: string, tableName: string) {
  const root = db
    .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName)?.rootpage;
  expect(typeof root).toBe("number");
  const ops = db.prepare(`EXPLAIN ${sql}`).all();
  const tableCursors = new Set<number>();
  for (const op of ops) {
    if (op.opcode === "OpenRead" && op.p2 === root) {
      tableCursors.add(Number(op.p1));
    }
  }
  return ops.filter((op) => op.opcode === "Column" && tableCursors.has(Number(op.p1)));
}

function measureStatement(
  db: NodeSqlite.DatabaseSync,
  sql: string,
  params: ReadonlyArray<NodeSqlite.SQLInputValue>,
) {
  const stmt = db.prepare(sql);
  stmt.all(...params);
  return {
    vmStep: stmt.stat("vmStep"),
    fullscanStep: stmt.stat("fullscanStep"),
    sort: stmt.stat("sort"),
  };
}

function withMigratedFile<E>(run: (filename: string) => Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "capture-check-"));
    const filename = NodePath.join(dir.path, "statev2.sqlite");
    yield* run(filename);
  });
}

it.effect(
  "keeps all five capture queries indexed and independent of large passing items and command cards",
  () =>
    withMigratedFile((filename) =>
      Effect.gen(function* () {
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

        using db = new NodeSqlite.DatabaseSync(filename);
        db.exec(
          "UPDATE codeship_migrations SET created_at = '2026-12-01 00:00:00' WHERE name = 'FailureLedger'",
        );

        const largePad = "x".repeat(50 * 1024);
        const threadCount = 4;
        const delegateCount = 105;
        const cardCount = 1900;

        db.exec("BEGIN");
        const insertSubagent = db.prepare(`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
            child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json
          ) VALUES (?, ?, 'run-1', 'node-1', 'codex', NULL, ?, ?, 'failed', ?, ?, ?, ?)
        `);
        const insertTurnItem = db.prepare(`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (?, ?, 'run-1', ?, ?, ?, ?, ?)
        `);
        let ordinal = 0;
        const insertTurn = (
          id: string,
          type: string,
          status: string,
          payload: string,
          thread = "thread-0",
          at = AT,
        ) => insertTurnItem.run(id, thread, ++ordinal, type, status, at, payload);
        const insertSchedule = db.prepare(`
          INSERT INTO scheduled_task_runs (
            run_id, task_id, trigger, scheduled_for, started_at, completed_at, outcome, thread_id
          ) VALUES (?, 'task-1', 'interval', ?, ?, ?, ?, 'thread-0')
        `);
        const insertCommand = db.prepare(`
          INSERT INTO command_runs (
            task_id, thread_id, run_id, command, cwd, directory, status, exit_code,
            started_at, deadline_at, ended_at, required_operation, expected_assertion, assertion_outcome
          ) VALUES (?, ?, 'run-1', 'echo test', '/tmp', '/tmp', ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        // 1,900 app-owned command cards with 50 KB payloads on shared threads.
        for (let i = 0; i < cardCount; i++) {
          const threadId = `thread-${i % threadCount}`;
          const subagentId = `card-${i}`;
          const payload = JSON.stringify({
            origin: "app_owned",
            subagentId,
            command: { command: "echo card" },
            pad: largePad,
          });
          insertSubagent.run(subagentId, threadId, null, "app_owned", AT, AT, AT, payload);
          insertTurn(`item-card-${i}`, "subagent", "failed", payload, threadId);
        }

        // 105 genuine failed delegates across the same shared threads (> LIMIT 100):
        // 5 older unresolved delegates (3 with turn items, 2 without) plus 100 newer recorded delegates
        // (85 via turn receipts, 15 via subagent receipts).
        for (let i = 0; i < delegateCount; i++) {
          const threadId = `thread-${i % threadCount}`;
          const subagentId = `delegate-${i}`;
          const unresolved = i < 5;
          const completedAt = unresolved
            ? `2026-12-02T08:00:0${i}.000Z`
            : `2026-12-02T09:${String(Math.floor((i - 5) / 60)).padStart(2, "0")}:${String((i - 5) % 60).padStart(2, "0")}.000Z`;
          const payload = JSON.stringify({ subagentId, pad: largePad });
          const addTurn = (id: string) =>
            insertTurn(id, "subagent", "failed", payload, threadId, completedAt);
          // The newest failed item must win over both an older failure and a later recovery.
          if (i === 0) addTurn("older-failure");
          if (i < 3 || (i >= 5 && i < 90)) addTurn(`item-delegate-${i}`);
          if (i === 0) addTurn("later-recovery");
          insertSubagent.run(
            subagentId,
            threadId,
            `child-${i}`,
            "provider_native",
            completedAt,
            completedAt,
            completedAt,
            payload,
          );
          // Where the node failed first, its own receipt takes precedence over the item.
          if (i === 90) addTurn("after-own-receipt");
        }
        db.exec(`UPDATE orchestration_v2_projection_turn_items SET status='completed'
          WHERE turn_item_id IN ('later-recovery', 'item-delegate-6')`);
        // Only Q5 can surface the unresolved delegates behind Q1's 100 newer failures.
        insertTurn("recovered", "error", "completed", '{"retry":{"attempt":2}}');
        insertTurn("tool-error", "dynamic_tool", "completed", '{"output":{"isError":true}}');
        insertTurn("broken-error", "error", "failed", BROKEN);
        insertTurn("broken-subagent", "subagent", "failed", BROKEN);
        insertTurn("broken-tool", "dynamic_tool", "completed", BROKEN);
        for (let i = 0; i < 96; i++) insertTurn(`item-error-${i}`, "error", "failed", "{}");

        // Push the cards and the retry outside the old rowid window without changing their dates.
        const passing = JSON.stringify({ output: { isError: false }, pad: largePad });
        for (let i = 0; i < 4000; i++) {
          insertTurn(
            `pass-${i}`,
            i % 2 ? "dynamic_tool" : "command_execution",
            "completed",
            passing,
          );
        }
        // Delete receipts for the 5 older unresolved delegates so Q5 must sort them ahead of 100 newer recorded ones.
        db.exec(`
          DELETE FROM failure_events
          WHERE attempt_id IN (
            'turn:item-delegate-0',
            'turn:item-delegate-1',
            'turn:item-delegate-2',
            'subagent:["delegate-3","2026-12-02T08:00:03.000Z"]',
            'subagent:["delegate-4","2026-12-02T08:00:04.000Z"]'
          )
        `);

        // 2,000 succeeded scheduled runs + 20 failed scheduled runs (via UPDATE to fire capture trigger).
        for (let i = 0; i < 2000; i++) {
          insertSchedule.run(`sched-ok-${i}`, AT, AT, AT, "succeeded");
        }
        for (let i = 0; i < 20; i++) {
          insertSchedule.run(`sched-fail-${i}`, AT, AT, AT, "running");
        }
        db.exec(
          "UPDATE scheduled_task_runs SET outcome = 'failed' WHERE run_id LIKE 'sched-fail-%'",
        );

        // 2,000 passing command runs + 20 failed/assertion command runs.
        for (let i = 0; i < 2000; i++) {
          insertCommand.run(`cmd-ok-${i}`, "thread-0", "exited", 0, AT, AT, AT, null, null, null);
        }
        for (let i = 0; i < 15; i++) {
          insertCommand.run(
            `cmd-fail-${i}`,
            "thread-0",
            "running",
            null,
            AT,
            AT,
            AT,
            null,
            null,
            null,
          );
        }
        db.exec(
          "UPDATE command_runs SET status = 'exited', exit_code = 1 WHERE task_id LIKE 'cmd-fail-%'",
        );
        for (let i = 0; i < 5; i++) {
          insertCommand.run(
            `cmd-assert-${i}`,
            "thread-0",
            "exited",
            0,
            AT,
            AT,
            AT,
            null,
            "must fail",
            "unexpected_pass",
          );
          db.prepare(
            `INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
             VALUES(?,'codeship','command_run','contract_violation','unexpected_pass',?,?)`,
          ).run(
            `command:cmd-assert-${i}`,
            AT,
            JSON.stringify({ taskId: `cmd-assert-${i}`, threadId: "thread-0" }),
          );
        }
        db.exec("COMMIT");

        const captureQueries = () => {
          const captured: Array<{ sql: string; params: Array<NodeSqlite.SQLInputValue> }> = [];
          const origPrepare = db.prepare.bind(db);
          db.prepare = ((sql: string) => {
            const stmt = origPrepare(sql);
            const origAll = stmt.all.bind(stmt);
            stmt.all = ((...args: Array<NodeSqlite.SQLInputValue>) => {
              captured.push({ sql, params: args });
              return origAll(...args);
            }) as typeof stmt.all;
            const origIterate = stmt.iterate.bind(stmt);
            stmt.iterate = ((...args: Array<NodeSqlite.SQLInputValue>) => {
              captured.push({ sql, params: args });
              return origIterate(...args);
            }) as typeof stmt.iterate;
            return stmt;
          }) as typeof db.prepare;
          try {
            const result = checkCapture(db, NOW);
            return { result, captured };
          } finally {
            db.prepare = origPrepare;
          }
        };

        const verifyPlans = () => {
          const { result, captured } = captureQueries();
          expect(result.drills).toEqual({
            session: true,
            required: true,
            schedule: true,
            stall: true,
            gate: true,
          });
          expect(captured).toHaveLength(5);
          const plans = captured.map(({ sql }) => explainPlan(db, sql).join("\n"));
          const [turns, schedules, cards, commands, delegates] = plans;
          for (const plan of [turns, cards]) {
            expect(plan).toContain(
              "orchestration_v2_projection_turn_items_failed_audit_idx (<expr>=? AND updated_at>? AND updated_at<?)",
            );
          }
          for (const plan of plans) {
            expect(plan).not.toMatch(/\bSCAN\b|TEMP B-TREE|rowid>\?/);
          }
          expect(turns).toContain(
            "SEARCH s USING INDEX sqlite_autoindex_orchestration_v2_projection_subagents_1 (subagent_id=?)",
          );
          expect(cards).toContain(
            "SEARCH c USING INDEX sqlite_autoindex_command_runs_1 (task_id=?)",
          );
          expect(schedules).toContain(
            "SEARCH s USING COVERING INDEX scheduled_task_runs_failed_completed_idx (completed_at>? AND completed_at<?)",
          );
          expect(commands).toContain(
            "SEARCH c USING INDEX command_runs_failed_audit_idx (ended_at>? AND ended_at<?)",
          );
          expect(delegates).toContain(
            "SEARCH a USING INDEX orchestration_v2_projection_subagents_failed_delegate_idx (completed_at>? AND completed_at<?)",
          );
          expect(delegates).toContain(
            "SEARCH i USING COVERING INDEX orchestration_v2_projection_turn_items_subagent_lookup_idx (thread_id=? AND <expr>=?",
          );
          for (const query of [captured[0]!, captured[2]!, captured[4]!]) {
            expect(
              tableCursorColumnReads(db, query.sql, "orchestration_v2_projection_turn_items"),
            ).toEqual([]);
          }
          expect(
            tableCursorColumnReads(db, captured[4]!.sql, "orchestration_v2_projection_subagents"),
          ).toEqual([]);

          const q1 = captured[0]!;
          const attempts = db
            .prepare(q1.sql)
            .all(...q1.params)
            .map((row) => row.attempt);
          expect(attempts).toEqual(
            expect.arrayContaining([
              'turn-retry:["recovered",2]',
              "turn:tool-error",
              "turn:broken-error",
              "turn:broken-subagent",
            ]),
          );
          expect(attempts).not.toContain("turn:broken-tool");
          // 100 turns, 20 schedules, 100 cards, 20 commands and 100 delegates including all five gaps.
          expect(result.coverage).toEqual({ expected: 340, observed: 335 });

          return captured.map(({ sql, params }, index) => {
            const stats = measureStatement(db, sql, params);
            if (index < 4) {
              expect(stats.fullscanStep).toBe(0);
              expect(stats.sort).toBe(0);
            }
            return stats.vmStep;
          });
        };

        const beforeAnalyze = verifyPlans();
        db.exec("ANALYZE");
        const afterAnalyze = verifyPlans();

        db.exec(`
          BEGIN;
          DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id LIKE 'card-%' AND CAST(substr(subagent_id, 6) AS INTEGER) >= 190;
          DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'item-card-%' AND CAST(substr(turn_item_id, 11) AS INTEGER) >= 190;
          DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'pass-%' AND CAST(substr(turn_item_id, 6) AS INTEGER) >= 400;
          DELETE FROM scheduled_task_runs WHERE run_id LIKE 'sched-ok-%' AND CAST(substr(run_id, 10) AS INTEGER) >= 200;
          DELETE FROM command_runs WHERE task_id LIKE 'cmd-ok-%' AND CAST(substr(task_id, 8) AS INTEGER) >= 200;
          COMMIT;
          ANALYZE;
        `);

        const checkScaling = (full: number[]) => {
          const trimmed = verifyPlans();
          full.forEach((steps, index) => {
            expect(steps, `Q${index + 1} VM steps`).toBeLessThanOrEqual(trimmed[index]! * 1.1);
          });
        };
        checkScaling(afterAnalyze);
        db.exec("DELETE FROM sqlite_stat1; ANALYZE sqlite_schema");
        checkScaling(beforeAnalyze);

        // With few receipts SQLite can choose a full ledger scan for each matching item.
        db.exec(`
          DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id <> 'delegate-0';
          DELETE FROM orchestration_v2_projection_turn_items WHERE type='subagent' AND turn_item_id <> 'item-delegate-0';
          DELETE FROM failure_events WHERE attempt_id NOT IN ('turn:tool-error','turn:broken-error','turn:item-error-0');
          ANALYZE;
        `);
        const delegates = captureQueries().captured[4]!;
        expect(explainPlan(db, delegates.sql).join("\n")).not.toMatch(/\bSCAN\b/);
      }),
    ),
);

it.effect(
  "migrates databases with malformed JSON payloads, preserves trigger drill parity, and speeds up live subagent triggers",
  () =>
    withMigratedFile((filename) =>
      Effect.gen(function* () {
        const migrationEntry = codeShipMigrationManifest.find(
          ([, name]) => name === "CaptureAuditIndexes",
        );
        expect(migrationEntry).toBeDefined();
        const migrationId = migrationEntry![0];

        yield* runMigrations({ toCodeShipMigrationInclusive: migrationId - 1 }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename })),
        );

        {
          using preDb = new NodeSqlite.DatabaseSync(filename);
          preDb.exec(`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
            ) VALUES ('pre-broken-item', 'thread-broken', 'run-1', 1, 'subagent', 'failed', '${AT}', '${BROKEN}');
            INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id,
              origin, status, started_at, completed_at, updated_at, payload_json
            ) VALUES ('pre-broken-sub', 'thread-broken', 'run-1', 'node-1', 'codex', NULL,
              'app_owned', 'failed', '${AT}', '${AT}', '${AT}', '${BROKEN}');
          `);
        }

        // Upgrading over pre-existing malformed payloads succeeds and recreates triggers to match failureSchema.
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

        using db = new NodeSqlite.DatabaseSync(filename);
        db.exec(
          "UPDATE codeship_migrations SET created_at = '2026-12-01 00:00:00' WHERE name = 'FailureLedger'",
        );

        // Malformed payloads remain writable after the new indexes and triggers are installed.
        db.exec(`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES ('post-broken-item', 'thread-broken', 'run-1', 2, 'subagent', 'failed', '${AT}', '${BROKEN}');
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id,
            origin, status, started_at, completed_at, updated_at, payload_json
          ) VALUES ('post-broken-sub', 'thread-broken', 'run-1', 'node-1', 'codex', NULL,
            'app_owned', 'failed', '${AT}', '${AT}', '${AT}', '${BROKEN}');
        `);

        const audit = captureAudit(filename, NOW);
        expect(audit.drills).toEqual({
          session: true,
          required: true,
          schedule: true,
          stall: true,
          gate: true,
        });

        // Verify the live trigger's captureSubagents query also uses the covering turn-item lookup index.
        const triggerQuery = captureSubagents(
          "orchestration_v2_projection_subagents s",
          "s",
          "s.subagent_id = 'post-broken-sub'",
          false,
        );
        const triggerPlan = explainPlan(db, triggerQuery).join("\n");
        expect(triggerPlan).toMatch(
          /SEARCH i USING COVERING INDEX orchestration_v2_projection_turn_items_subagent_lookup_idx \(thread_id=\? AND <expr>=\?/,
        );
      }),
    ),
);
