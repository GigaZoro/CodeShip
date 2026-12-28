// @effect-diagnostics nodeBuiltinImport:off -- Exercises native SQLite query plans and StatementSync stats directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import { codeShipMigrationManifest, runMigrations } from "../persistence/Migrations.ts";
import { checkCapture } from "./captureCheck.ts";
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
  "indexes and materializes every capture-audit query and keeps work invariant to command-card bloat",
  () =>
    withMigratedFile((filename) =>
      Effect.gen(function* () {
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

        using db = new NodeSqlite.DatabaseSync(filename);
        db.exec(
          "UPDATE codeship_migrations SET created_at = '2026-12-01 00:00:00' WHERE name = 'FailureLedger'",
        );

        // Seed 2,000 x 50 KB payload rows across shared threads (95% command cards, 5% delegates),
        // plus 2,000 passing command runs / succeeded scheduled runs alongside failed rows.
        const largePad = "x".repeat(50 * 1024);
        const threadCount = 4;
        const totalSubagents = 2005;
        const delegateCount = 105;
        const cardCount = totalSubagents - delegateCount;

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
          ) VALUES (?, ?, 'run-1', ?, 'subagent', 'failed', ?, ?)
        `);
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
          insertTurnItem.run(`item-card-${i}`, threadId, i + 1, AT, payload);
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
          const payload = JSON.stringify({
            subagentId,
            ...(i === 10 ? { retry: { attempt: 2 } } : {}),
            pad: largePad,
          });
          if (i < 3 || (i >= 5 && i < 90)) {
            // Turn item fails first, so the delegate's receipt is on turn:<id> rather than subagent:[...].
            insertTurnItem.run(
              `item-delegate-${i}`,
              threadId,
              cardCount + i + 1,
              completedAt,
              payload,
            );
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
          } else {
            // Subagent row fails without a turn item, recorded under subagent:[...].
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
          }
        }
        // Fill Q1's LIMIT 100 with newer failed error items so only Q5 can surface the 5 older unresolved delegates.
        const insertErrorItem = db.prepare(`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (?, 'thread-0', 'run-1', ?, 'error', 'failed', ?, '{}')
        `);
        for (let i = 0; i < 100; i++) {
          insertErrorItem.run(`item-error-${i}`, cardCount + delegateCount + i + 1, AT);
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
          // All 5 older unresolved delegates surface via Q5 ahead of 100 newer recorded delegates:
          // expected = 100 (Q1 errors) + 20 (Q2 schedules) + 100 (Q5 delegates) + 100 (Q3 cards) + 20 (Q4 commands) = 340.
          expect(result.coverage).toEqual({ expected: 340, observed: 335 });

          const q1 = captured.find(
            (q) =>
              q.sql.includes("FROM orchestration_v2_projection_turn_items i") &&
              !q.sql.includes("LEFT JOIN command_runs"),
          );
          const q2 = captured.find((q) => q.sql.includes("FROM scheduled_task_runs s"));
          const q3 = captured.find((q) => q.sql.includes("LEFT JOIN command_runs c"));
          const q4 = captured.find((q) => q.sql.includes("FROM command_runs c"));
          const q5 = captured.find((q) =>
            q.sql.includes("FROM orchestration_v2_projection_subagents a"),
          );
          expect(q1).toBeDefined();
          expect(q2).toBeDefined();
          expect(q3).toBeDefined();
          expect(q4).toBeDefined();
          expect(q5).toBeDefined();

          // Q5_delegates: MATERIALIZE, <=1 correlated turn_items lookup using COVERING INDEX with BOTH thread_id=? and <expr>=?,
          // indexed subagents lookup, and zero base-table Column reads on subagents or turn_items.
          const q5Plan = explainPlan(db, q5!.sql);
          const q5Text = q5Plan.join("\n");
          expect(q5Text).toContain("MATERIALIZE");
          const turnItemLookups = q5Plan.filter((line) =>
            line.includes("orchestration_v2_projection_turn_items"),
          );
          expect(turnItemLookups).toHaveLength(1);
          expect(turnItemLookups[0]).toMatch(
            /SEARCH i USING COVERING INDEX orchestration_v2_projection_turn_items_subagent_lookup_idx \(thread_id=\? AND <expr>=\?/,
          );
          const subagentLookups = q5Plan.filter((line) =>
            line.includes("orchestration_v2_projection_subagents"),
          );
          expect(subagentLookups).toHaveLength(1);
          expect(subagentLookups[0]).toMatch(
            /SEARCH a USING INDEX orchestration_v2_projection_subagents_failed_delegate_idx \(completed_at>\? AND completed_at<\?\)/,
          );
          expect(
            tableCursorColumnReads(db, q5!.sql, "orchestration_v2_projection_turn_items"),
          ).toEqual([]);
          expect(
            tableCursorColumnReads(db, q5!.sql, "orchestration_v2_projection_subagents"),
          ).toEqual([]);

          // Q2_scheduled_runs: covering index seek, no SCAN, no TEMP B-TREE.
          const q2Text = explainPlan(db, q2!.sql).join("\n");
          expect(q2Text).toMatch(
            /SEARCH s USING COVERING INDEX scheduled_task_runs_failed_completed_idx \(completed_at>\? AND completed_at<\?\)/,
          );
          expect(q2Text).not.toContain("SCAN");
          expect(q2Text).not.toContain("TEMP B-TREE");

          // Q4_command_runs: partial index seek, no SCAN, no TEMP B-TREE.
          const q4Text = explainPlan(db, q4!.sql).join("\n");
          expect(q4Text).toMatch(
            /SEARCH c USING INDEX command_runs_failed_audit_idx \(ended_at>\? AND ended_at<\?\)/,
          );
          expect(q4Text).not.toContain("SCAN");
          expect(q4Text).not.toContain("TEMP B-TREE");

          // Q1_turn_items: bounded rowid seek + PK seek on subagents.
          const q1Text = explainPlan(db, q1!.sql).join("\n");
          expect(q1Text).toContain("SEARCH i USING INTEGER PRIMARY KEY (rowid>?)");
          expect(q1Text).toContain(
            "SEARCH s USING INDEX sqlite_autoindex_orchestration_v2_projection_subagents_1 (subagent_id=?)",
          );
          expect(q1Text).not.toMatch(/\bSCAN\b/);

          // Q3_command_cards: bounded rowid seek + PK seek on command_runs.
          const q3Text = explainPlan(db, q3!.sql).join("\n");
          expect(q3Text).toContain("SEARCH i USING INTEGER PRIMARY KEY (rowid>?)");
          expect(q3Text).toContain(
            "SEARCH c USING INDEX sqlite_autoindex_command_runs_1 (task_id=?)",
          );
          expect(q3Text).not.toMatch(/\bSCAN\b/);

          return { q2: q2!, q4: q4!, q5: q5! };
        };

        // Check before ANALYZE and after ANALYZE (with sqlite_stat1 populated on skewed data).
        verifyPlans();
        db.exec("ANALYZE");
        const { q2, q4, q5 } = verifyPlans();

        // Deterministic scaling proof via StatementSync.stat (immune to CI runner load):
        // removing 90% of command-card bloat and passing runs barely changes vmStep.
        const fullQ2 = measureStatement(db, q2.sql, q2.params);
        const fullQ4 = measureStatement(db, q4.sql, q4.params);
        const fullQ5 = measureStatement(db, q5.sql, q5.params);
        expect(fullQ2.fullscanStep).toBe(0);
        expect(fullQ2.sort).toBe(0);
        expect(fullQ4.fullscanStep).toBe(0);
        expect(fullQ4.sort).toBe(0);

        db.exec(`
          DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id LIKE 'card-%' AND CAST(substr(subagent_id, 6) AS INTEGER) >= 190;
          DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'item-card-%' AND CAST(substr(turn_item_id, 11) AS INTEGER) >= 190;
          DELETE FROM scheduled_task_runs WHERE run_id LIKE 'sched-ok-%' AND CAST(substr(run_id, 10) AS INTEGER) >= 200;
          DELETE FROM command_runs WHERE task_id LIKE 'cmd-ok-%' AND CAST(substr(task_id, 8) AS INTEGER) >= 200;
        `);

        const trimmedQ2 = measureStatement(db, q2.sql, q2.params);
        const trimmedQ4 = measureStatement(db, q4.sql, q4.params);
        const trimmedQ5 = measureStatement(db, q5.sql, q5.params);
        expect(fullQ2.vmStep).toBeLessThanOrEqual(trimmedQ2.vmStep * 1.1);
        expect(fullQ4.vmStep).toBeLessThanOrEqual(trimmedQ4.vmStep * 1.1);
        expect(fullQ5.vmStep).toBeLessThanOrEqual(trimmedQ5.vmStep * 1.1);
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

        const audit = checkCapture(db, NOW);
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
