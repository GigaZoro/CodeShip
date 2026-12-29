// The newest-fork-migration guard reads every persistence file, which the changed-test selector cannot see.
// @test-input ./**/*.ts
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FailureQueueMigrationSettings } from "./CodeShipMigrations/083_FailureQueueHoldOwnership.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  codeShipMigrationManifest,
  hasPendingMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import { seedLegacyCodeShipDatabase } from "./codeShipMigration.testkit.ts";
import CompactOrchestrationIds from "./CodeShipMigrations/014_CompactOrchestrationIds.ts";
import {
  legacyCodeShipMigrationNames,
  reconcileCodeShipMigrationLedger,
} from "./reconcileCodeShipMigrationLedger.ts";
import ScheduledTaskRunHistory from "./CodeShipMigrations/004_ScheduledTaskRunHistory.ts";
import AutoQuotaObservations from "./CodeShipMigrations/056_AutoQuotaObservations.ts";
import WorkflowParticipantIndex from "./CodeShipMigrations/057_WorkflowParticipantIndex.ts";
import AutoQuotaShadow from "./CodeShipMigrations/058_AutoQuotaShadow.ts";
import AutoQuotaRequestTime from "./CodeShipMigrations/059_AutoQuotaRequestTime.ts";
import CommandRunReceipts from "./CodeShipMigrations/061_CommandRunReceipts.ts";
import ApiCreditGrantStop from "./CodeShipMigrations/062_ApiCreditGrantStop.ts";
import LiveWorktreeIndex from "./CodeShipMigrations/063_LiveWorktreeIndex.ts";
import ServerUpdateReceipts from "./CodeShipMigrations/065_ServerUpdateReceipts.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const codeShipHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM codeship_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("reclassifies only retained denied tool receipts and moves their daily totals", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 106 });
      yield* sql`DROP TRIGGER failure_turn_0`;
      yield* sql`DROP TRIGGER failure_turn_1`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('blocked','t','run',1,'command_execution','failed','2026-12-20','{"toolNonExecutionKind":"permission-rule"}'),
          ('real','t','run',2,'command_execution','failed','2026-12-20','{}'),
          ('unrelated','t','run',3,'command_execution','failed','2026-12-20','{"toolNonExecutionKind":"permission-rule"}')`;
      yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,occurred_at,evidence)
        SELECT 'turn:'||turn_item_id,'codeship',type,'turn_failed',updated_at,
          json_object('threadId',thread_id,'turnItemId',turn_item_id,
            'runId',CASE WHEN turn_item_id='unrelated' THEN 'other' ELSE run_id END)
        FROM orchestration_v2_projection_turn_items ORDER BY ordinal`;
      yield* sql`INSERT INTO failure_overflow(attempt_id) VALUES('turn:blocked')`;
      yield* sql`UPDATE failure_daily SET overflow=1`;
      yield* runMigrations();
      assert.deepEqual(yield* sql`SELECT seq,class,code FROM failure_events ORDER BY seq`, [
        { seq: 1, class: "tool_not_executed", code: "permission-rule" },
        { seq: 2, class: "turn_failed", code: null },
        { seq: 3, class: "turn_failed", code: null },
      ]);
      assert.deepEqual(
        yield* sql`SELECT json_extract(signature,'$[2]') kind,events,overflow
        FROM failure_daily ORDER BY kind`,
        [
          { kind: "tool_not_executed", events: 1, overflow: 1 },
          { kind: "turn_failed", events: 2, overflow: 0 },
        ],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('after','t','run',4,'dynamic_tool','running','2026-12-20','{}')`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status='failed',
        payload_json='{"toolNonExecutionKind":"permission-rule"}' WHERE turn_item_id='after'`;
      assert.deepEqual(
        yield* sql`SELECT class,code FROM failure_events WHERE attempt_id='turn:after'`,
        [{ class: "tool_not_executed", code: "permission-rule" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reclassifies a denied MCP tool error and keeps a row the new class would oversize",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toCodeShipMigrationInclusive: 106 });
        yield* sql`DROP TRIGGER failure_turn_0`;
        yield* sql`DROP TRIGGER failure_turn_1`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('mcp','t','run',1,'dynamic_tool','failed','2026-12-20','{"toolNonExecutionKind":"permission-rule"}'),
          ('big','t','run',2,'command_execution','failed','2026-12-20','{"toolNonExecutionKind":"permission-rule"}')`;
        yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
        VALUES('turn:mcp','codeship','dynamic_tool','contract_violation','mcp_is_error','2026-12-20',
          json_object('threadId','t','turnItemId','mcp','runId','run'))`;
        // The row sits 2 bytes under the cap, and the longer class and code would add 21.
        const evidence = { threadId: "t", turnItemId: "big", runId: "run", pad: "" };
        const fixed = "turn:big".length + "codeship".length + "command_execution".length;
        const pad =
          32766 - fixed - "turn_failed[masked]{}{}".length - JSON.stringify(evidence).length;
        yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,occurred_at,evidence)
        VALUES('turn:big','codeship','command_execution','turn_failed','2026-12-20',
          ${JSON.stringify({ ...evidence, pad: "x".repeat(pad) })})`;
        const moved = [
          { seq: 1, class: "tool_not_executed", code: "permission-rule" },
          { seq: 2, class: "turn_failed", code: null },
        ];
        const totals = [
          { signature: '["codeship","command_execution","turn_failed",null]', events: 1 },
          {
            signature: '["codeship","dynamic_tool","tool_not_executed","permission-rule"]',
            events: 1,
          },
        ];
        yield* runMigrations();
        assert.deepEqual(yield* sql`SELECT seq,class,code FROM failure_events ORDER BY seq`, moved);
        assert.deepEqual(
          yield* sql`SELECT signature,events FROM failure_daily ORDER BY signature`,
          totals,
        );
        yield* sql`DELETE FROM codeship_migrations WHERE migration_id=107`;
        yield* runMigrations();
        assert.deepEqual(yield* sql`SELECT seq,class,code FROM failure_events ORDER BY seq`, moved);
        assert.deepEqual(
          yield* sql`SELECT signature,events FROM failure_daily ORDER BY signature`,
          totals,
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("counts failure records retention removed before the ledger kept evidence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 95 });
      for (const attempt of ["one", "two", "three"])
        yield* sql`INSERT INTO failure_events (attempt_id, producer, stage, class, code, occurred_at)
          VALUES (${attempt}, 'codeship_gate', 'landing', 'required_operation_failed', 'exit_1', '2026-12-02T10:00:00.000Z')`;
      yield* sql`DELETE FROM failure_events WHERE seq = 1`;
      yield* runMigrations();
      const state = sql<{ readonly pruned: number }>`
        SELECT pruned_through AS pruned FROM failure_ledger_state WHERE id = 1
      `;
      assert.deepEqual(yield* state, [{ pruned: 1 }]);
      yield* sql`DELETE FROM failure_events WHERE seq = 3`;
      assert.deepEqual(yield* state, [{ pruned: 3 }]);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps exact Windows identity separate from legacy millisecond evidence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toCodeShipMigrationInclusive: 20 });
      yield* sql`INSERT INTO command_runs (task_id, thread_id, run_id, command, cwd, directory, status, started_at, deadline_at, process_started_at)
        VALUES ('legacy-ms', 'thread', 'run', 'true', '/tmp', '/tmp/old', 'running', '2026-11-19T00:00:00Z', '2026-11-19T01:00:00Z', 1795046400123)`;
      yield* runMigrations();
      assert.deepEqual(
        yield* sql`SELECT process_identity, windows_created_at FROM command_runs WHERE task_id = 'legacy-ms'`,
        [{ process_identity: "time:1795046400123", windows_created_at: null }],
      );
      const exact = "134395200001234567";
      yield* sql`UPDATE command_runs SET windows_created_at = ${exact} WHERE task_id = 'legacy-ms'`;
      assert.deepEqual(
        yield* sql`SELECT windows_created_at, typeof(windows_created_at) AS storage FROM command_runs WHERE task_id = 'legacy-ms'`,
        [{ windows_created_at: exact, storage: "text" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([22, 40, 41])(
    "adds launch evidence after CodeShip migration %s already ran",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toCodeShipMigrationInclusive: id });
        assert.deepEqual(
          (yield* codeShipHistory).at(-1),
          codeShipMigrationManifest.find(([migrationId]) => migrationId === id),
        );
        const before = yield* sql<{ name: string }>`PRAGMA table_info(command_runs)`;
        assert.equal(
          before.some((column) => column.name === "launch_error"),
          id === 41,
        );
        assert.isFalse(before.some((column) => column.name === "reported_at"));
        yield* sql`INSERT INTO command_runs (task_id, thread_id, run_id, command, cwd, directory, status, started_at, deadline_at, delivered_at)
          VALUES ('old-delivered', 'thread', 'run', 'true', '/tmp', '/tmp/old', 'exited', '2026-11-19T00:00:00Z', '2026-11-19T01:00:00Z', '2026-11-19T00:01:00Z')`;
        yield* runMigrations();
        const after = yield* sql<{
          name: string;
          notnull: number;
        }>`PRAGMA table_info(command_runs)`;
        assert.equal(after.find((column) => column.name === "launch_error")?.notnull, 0);
        assert.equal(after.find((column) => column.name === "reported_at")?.notnull, 0);
        assert.equal(after.find((column) => column.name === "exit_status_error")?.notnull, 0);
        assert.equal(after.find((column) => column.name === "stop_leftovers")?.notnull, 0);
        assert.deepEqual(
          yield* sql`SELECT reported_at, delivered_at, effective_shell, pipefail FROM command_runs WHERE task_id = 'old-delivered'`,
          [
            {
              reported_at: "2026-11-19T00:01:00Z",
              delivered_at: "2026-11-19T00:01:00Z",
              effective_shell: null,
              pipefail: null,
            },
          ],
        );
        assert.deepEqual(
          (yield* codeShipHistory).filter(
            ([migrationId]) => migrationId >= 41 && migrationId <= 45,
          ),
          [
            [41, "CommandLaunchError"],
            [42, "CommandResultReported"],
            [43, "CommandWindowsIdentity"],
            [44, "CommandExitStatusError"],
            [45, "CommandStopLeftovers"],
          ],
        );
        assert.deepEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps scheduler-owned occurrence history when migrating it into startup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 80 });
      yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count
        ) VALUES (
          'inbox', 'Inbox', 'Process inbox', 1, '{"type":"interval","everyMs":60000}',
          'project', '{"type":"root"}', '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', 'user', 'web', '2026-11-08T00:00:00.000Z',
          '2026-11-08T00:00:00.000Z', 'succeeded', 1
        )
      `;
      yield* ScheduledTaskRunHistory;
      yield* sql`INSERT INTO scheduled_task_runs (run_id, task_id, trigger, scheduled_for, started_at, outcome)
        VALUES ('old-run', 'inbox', 'scheduled', '2026-11-08T01:00:00.000Z', '2026-11-08T01:05:00.000Z', 'succeeded')`;
      yield* runMigrations();
      assert.deepEqual(
        yield* sql`SELECT run_id, scheduled_for, check_json FROM scheduled_task_runs`,
        [{ run_id: "old-run", scheduled_for: "2026-11-08T01:00:00.000Z", check_json: null }],
      );
      assert.deepEqual(yield* sql`SELECT title, prompt, description_json FROM scheduled_tasks`, [
        { title: "Inbox", prompt: "Process inbox", description_json: null },
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM scheduled_task_run_conditions`, []);
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "preserves incremental compaction progress when upgrading to Auto quota reporting",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toCodeShipMigrationInclusive: 36 });
        yield* sql`INSERT INTO orchestration_v2_event_store_compaction (id, compacted_through_sequence)
        VALUES (1, 41)`;
        assert.deepEqual(yield* runMigrations({ toCodeShipMigrationInclusive: 58 }), [
          [37, "UsageStopReplay"],
          [38, "UsageStopSteerTargets"],
          [39, "CommandRunLaterPidHolder"],
          [40, "UsageLimitRefusals"],
          [41, "CommandLaunchError"],
          [42, "CommandResultReported"],
          [43, "CommandWindowsIdentity"],
          [44, "CommandExitStatusError"],
          [45, "CommandStopLeftovers"],
          [46, "TextGenerationUsage"],
          [47, "ProviderThreadPinnedSystemInstructions"],
          [48, "DetachedSessionHosts"],
          [49, "ApiCreditBalances"],
          [50, "LaunchedThreadIndex"],
          [51, "SubagentsDropLaunchedFrom"],
          [52, "OpeningUserMessageIndex"],
          [53, "ActiveLaunchedThreadIndex"],
          [54, "PayloadIndexesJsonValid"],
          [55, "RunDemandIndex"],
          [56, "AutoQuotaObservations"],
          [57, "WorkflowParticipantIndex"],
          [58, "AutoQuotaShadow"],
        ]);
        yield* sql`INSERT INTO auto_quota_shadow
        (request_key, project_key, work_class, mode, observed_ms, event_cursor, funding_evidence)
        VALUES ('existing', 'project', 'interactive', 'shadow', 5, 41, 'unknown')`;
        assert.deepEqual(yield* runMigrations({ toCodeShipMigrationInclusive: 59 }), [
          [59, "AutoQuotaRequestTime"],
        ]);
        assert.deepEqual((yield* codeShipHistory).slice(-24), [
          [36, "IncrementalEventStoreCompaction"],
          [37, "UsageStopReplay"],
          [38, "UsageStopSteerTargets"],
          [39, "CommandRunLaterPidHolder"],
          [40, "UsageLimitRefusals"],
          [41, "CommandLaunchError"],
          [42, "CommandResultReported"],
          [43, "CommandWindowsIdentity"],
          [44, "CommandExitStatusError"],
          [45, "CommandStopLeftovers"],
          [46, "TextGenerationUsage"],
          [47, "ProviderThreadPinnedSystemInstructions"],
          [48, "DetachedSessionHosts"],
          [49, "ApiCreditBalances"],
          [50, "LaunchedThreadIndex"],
          [51, "SubagentsDropLaunchedFrom"],
          [52, "OpeningUserMessageIndex"],
          [53, "ActiveLaunchedThreadIndex"],
          [54, "PayloadIndexesJsonValid"],
          [55, "RunDemandIndex"],
          [56, "AutoQuotaObservations"],
          [57, "WorkflowParticipantIndex"],
          [58, "AutoQuotaShadow"],
          [59, "AutoQuotaRequestTime"],
        ]);
        assert.deepEqual(
          yield* sql`SELECT compacted_through_sequence FROM orchestration_v2_event_store_compaction`,
          [{ compacted_through_sequence: 41 }],
        );
        assert.deepEqual(yield* sql`SELECT request_key, requested_ms FROM auto_quota_shadow`, [
          { request_key: "existing", requested_ms: null },
        ]);
        assert.deepEqual(
          yield* runMigrations(),
          codeShipMigrationManifest.filter(([id]) => id > 59),
        );
        assert.deepEqual(yield* sql`SELECT request_key, exclusions_json FROM auto_quota_shadow`, [
          { request_key: "existing", exclusions_json: null },
        ]);
        assert.deepEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "creates incident fix claim, history, dismissal-history, and revert tables on fresh and upgraded databases",
    () =>
      Effect.gen(function* () {
        const expectedTables = [
          "incident_claim_history",
          "incident_fix_attempts",
          "incident_fix_reverts",
          "monitoring_fix_chat_dismissal_history",
          "monitoring_incident_occurrences",
          "monitoring_incidents",
        ];
        const checkSchema = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name IN ${sql.in(expectedTables)}
            ORDER BY name
          `;
          assert.deepEqual(
            tables.map((row) => row.name),
            expectedTables,
          );
          const indexes = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'index' AND name IN (
              'monitoring_incident_evidence',
              'incident_fix_failures_by_head',
              'incident_claim_history_by_incident',
              'monitoring_fix_chat_dismissal_history_by_thread',
              'incident_fix_reverts_by_day'
            )
            ORDER BY name
          `;
          assert.deepEqual(
            indexes.map((row) => row.name),
            [
              "incident_claim_history_by_incident",
              "incident_fix_failures_by_head",
              "incident_fix_reverts_by_day",
              "monitoring_fix_chat_dismissal_history_by_thread",
              "monitoring_incident_evidence",
            ],
          );
          assert.deepEqual(yield* runMigrations(), []);
        });

        // Fresh database: runs full migration history cleanly.
        yield* Effect.gen(function* () {
          yield* runMigrations();
          yield* checkSchema;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

        // Upgrade from the real released migration history right before IncidentFixAttempts, preserving data.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const incidentMigration = codeShipMigrationManifest.find(
            ([, name]) => name === "IncidentFixAttempts",
          );
          assert.ok(incidentMigration);
          const [incidentMigrationId] = incidentMigration;
          yield* runMigrations({ toCodeShipMigrationInclusive: incidentMigrationId - 1 });
          yield* sql`
            INSERT INTO monitoring_fix_chats
              (thread_id, code, started_at, scope_json, environment_id, analyzer_version)
            VALUES (
              'monitoring-fix:pre-upgrade',
              'run_failures',
              '2026-12-20T00:00:00.000Z',
              NULL,
              'env:vps',
              1
            )
          `;
          assert.deepEqual(
            yield* runMigrations(),
            codeShipMigrationManifest.filter(([id]) => id >= incidentMigrationId),
          );
          yield* checkSchema;
          assert.deepEqual(
            yield* sql`SELECT thread_id, code FROM monitoring_fix_chats WHERE thread_id = 'monitoring-fix:pre-upgrade'`,
            [{ thread_id: "monitoring-fix:pre-upgrade", code: "run_failures" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
      }),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const expectedMigrations = [...v2Migrations, ...codeShipMigrationManifest];
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        expectedMigrations,
      );
      assert.deepStrictEqual(
        steps,
        expectedMigrations.map((_, index) => ({
          current: index + 1,
          total: expectedMigrations.length,
        })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), [
        ...v2Migrations,
        ...codeShipMigrationManifest,
      ]);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(yield* runMigrations(), [
        ...migrationManifest.filter(([id]) => id >= 70),
        ...codeShipMigrationManifest,
      ]);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still starts after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [directory, manifest] of [
      ["Migrations", migrationManifest],
      ["CodeShipMigrations", codeShipMigrationManifest],
    ] as const) {
      const dir = path.join(import.meta.dirname, directory);
      const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
        const match = /^(\d+)_(\w+)\.ts$/.exec(name);
        return match ? [[Number(match[1]), match[2]] as const] : [];
      });
      assert.deepStrictEqual(
        files.toSorted(([a], [b]) => a - b),
        manifest,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

// A landing renumbers a branch's fork migration only when Migrations.ts is its sole conflict, and it rewrites stop
// points but not [id, "Name"] literals: a list naming every new migration conflicts on each concurrent one (AB#14228).
it.effect("names the newest fork migration by number only in Migrations.ts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const newest = codeShipMigrationManifest.at(-1);
    assert.ok(newest);
    const [id, name] = newest;
    const entry = new RegExp(`\\[\\s*${id}\\s*,\\s*"${name}"\\s*\\]`);
    const naming: Array<string> = [];
    for (const file of yield* fs.readDirectory(import.meta.dirname, { recursive: true })) {
      if (!file.endsWith(".ts") || file === "Migrations.ts") continue;
      if (entry.test(yield* fs.readFileString(path.join(import.meta.dirname, file)))) {
        naming.push(file);
      }
    }
    assert.deepStrictEqual(naming, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([85, 92, 94, 95, 96, 97, 99, 101, 103, 105, 112, 113, 114, 115])(
  "upgrades released fork history through %s without replaying fork migrations",
  (throughId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyCodeShipDatabase(throughId);
      yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-11-10 01:02:03' WHERE migration_id >= 78`;
      yield* sql`INSERT INTO peer_scheduled_task_snapshots (environment_id, tasks_json, checked_at)
      VALUES ('peer', '[{"title":"keep"}]', '2026-11-10')`;
      yield* sql`INSERT INTO shared_setting_versions (setting_key, kind, value_json, updated_at, origin)
      VALUES ('chatWidth', 'shared', '"wide"', '2026-11-10', 'mac')`;
      const snapshots = yield* sql`SELECT * FROM peer_scheduled_task_snapshots`;
      const settings = yield* sql`SELECT * FROM shared_setting_versions`;
      assert.isTrue(yield* hasPendingMigrations());
      assert.deepEqual(yield* runMigrations(), [
        ...migrationManifest.filter(([id]) => id >= 78),
        ...codeShipMigrationManifest.filter(([id]) => id > throughId - 77),
      ]);
      assert.deepEqual(yield* history, migrationManifest);
      assert.deepEqual(
        yield* sql`SELECT migration_id, name, created_at FROM codeship_migrations WHERE migration_id <= ${throughId - 77} ORDER BY migration_id`,
        codeShipMigrationManifest
          .filter(([id]) => id <= throughId - 77)
          .map(([migration_id, name]) => ({
            migration_id,
            name,
            created_at: "2026-11-10 01:02:03",
          })),
      );
      assert.deepEqual(yield* sql`SELECT * FROM peer_scheduled_task_snapshots`, snapshots);
      assert.deepEqual(yield* sql`SELECT * FROM shared_setting_versions`, settings);
      assert.include(
        (yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`).map(
          ({ name }) => name,
        ),
        "thread_mode",
      );
      assert.include(
        (yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(orchestration_v2_projection_messages)`).map(({ name }) => name),
        "search_text",
      );
      assert.deepEqual(yield* sql`SELECT * FROM auth_connect_devices`, []);
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "runs upstream then fork migrations on a new database, with no fork work in a limited run",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(
        yield* runMigrations({ toMigrationInclusive: 1 }),
        migrationManifest.slice(0, 1),
      );
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'codeship_migrations'`,
        [],
      );
      assert.deepEqual(yield* runMigrations(), [
        ...migrationManifest.slice(1),
        ...codeShipMigrationManifest,
      ]);
      assert.deepEqual(yield* history, migrationManifest);
      assert.deepEqual(
        yield* sql`SELECT migration_id AS id, name FROM codeship_migrations ORDER BY migration_id`,
        codeShipMigrationManifest.map(([id, name]) => ({ id, name })),
      );
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "moves an interrupted legacy compaction cursor and resumes after its committed rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyCodeShipDatabase(90);
      const insert = (eventId: string, version: number) => sql`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json)
      VALUES (${eventId}, 'thread', 'thread', ${version}, 'node.updated', '2026-11-14', 'system',
        '{"id":"run:thread:mcp%3Alaunch%3Aabc:ordinal:1"}', '{}')`;
      yield* insert("first", 1);
      const step = yield* sql.withTransaction(
        CompactOrchestrationIds.step(JSON.stringify({ table: "orchestration_events", rowid: 0 })),
      );
      assert.isDefined(step.next);
      yield* sql`CREATE TABLE migration_progress (migration_id INTEGER PRIMARY KEY NOT NULL, cursor_json TEXT NOT NULL)`;
      yield* sql`INSERT INTO migration_progress VALUES (91, ${step.next!})`;
      yield* insert("after-kill", 2);
      yield* reconcileCodeShipMigrationLedger();
      assert.deepEqual(yield* sql`SELECT * FROM codeship_migration_progress`, [
        { migration_id: 14, cursor_json: step.next },
      ]);
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'migration_progress'`,
        [],
      );
      assert.deepEqual(yield* reconcileCodeShipMigrationLedger(), []);
      yield* runMigrations();
      assert.deepEqual(
        yield* sql`SELECT event_id, json_extract(payload_json, '$.id') AS id FROM orchestration_events ORDER BY sequence`,
        [
          { event_id: "first", id: "run:thread:mcp:launch:abc:ordinal:1" },
          { event_id: "after-kill", id: "run:thread:mcp%3Alaunch%3Aabc:ordinal:1" },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'codeship_migration_progress'`,
        [],
      );
      assert.deepEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([
  [97, 20],
  [100, 23],
] as const)(
  "moves an interrupted cursor of legacy fork migration %s to fork migration %s",
  ([legacyId, forkId]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyCodeShipDatabase(legacyId - 1);
      const cursor = JSON.stringify({ last: 7 });
      yield* sql`CREATE TABLE migration_progress (migration_id INTEGER PRIMARY KEY NOT NULL, cursor_json TEXT NOT NULL)`;
      yield* sql`INSERT INTO migration_progress VALUES (${legacyId}, ${cursor})`;
      yield* reconcileCodeShipMigrationLedger();
      assert.deepEqual(yield* sql`SELECT * FROM codeship_migration_progress`, [
        { migration_id: forkId, cursor_json: cursor },
      ]);
      assert.deepEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'migration_progress'`,
        [],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("moves main's released Auto quota migrations past the sync's own fork migrations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 77 });
    let legacyId = 78;
    for (const name of legacyCodeShipMigrationNames) {
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
        VALUES (${legacyId}, ${name}, '2026-11-28 01:02:03')`;
      legacyId += 1;
    }
    yield* reconcileCodeShipMigrationLedger();
    assert.deepEqual(
      yield* sql`SELECT migration_id, name FROM codeship_migrations WHERE migration_id >= 52 ORDER BY migration_id`,
      [
        { migration_id: 52, name: "OpeningUserMessageIndex" },
        { migration_id: 53, name: "ActiveLaunchedThreadIndex" },
        { migration_id: 56, name: "AutoQuotaObservations" },
        { migration_id: 57, name: "WorkflowParticipantIndex" },
        { migration_id: 58, name: "AutoQuotaShadow" },
        { migration_id: 59, name: "AutoQuotaRequestTime" },
        { migration_id: 61, name: "CommandRunReceipts" },
        { migration_id: 62, name: "ApiCreditGrantStop" },
        { migration_id: 63, name: "LiveWorktreeIndex" },
        { migration_id: 65, name: "ServerUpdateReceipts" },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT migration_id FROM effect_sql_migrations WHERE migration_id >= 78`,
      [],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("runs the sync's own fork migrations that main's released history never recorded", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Main's release ran upstream through 77, then every fork migration recorded upstream at 78-138.
    yield* runMigrations({ toMigrationInclusive: 77, toCodeShipMigrationInclusive: 53 });
    yield* Migrator.make({})({
      loader: Migrator.fromRecord({
        "56_AutoQuotaObservations": AutoQuotaObservations,
        "57_WorkflowParticipantIndex": WorkflowParticipantIndex,
        "58_AutoQuotaShadow": AutoQuotaShadow,
        "59_AutoQuotaRequestTime": AutoQuotaRequestTime,
        "61_CommandRunReceipts": CommandRunReceipts,
        "62_ApiCreditGrantStop": ApiCreditGrantStop,
        "63_LiveWorktreeIndex": LiveWorktreeIndex,
        "65_ServerUpdateReceipts": ServerUpdateReceipts,
      }),
      table: "codeship_migrations",
    });
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
      SELECT migration_id + CASE WHEN migration_id < 54 THEN 77 WHEN migration_id < 60 THEN 75 WHEN migration_id < 64 THEN 74 ELSE 73 END, name, created_at
      FROM codeship_migrations`;
    yield* sql`DROP TABLE codeship_migrations`;
    assert.deepEqual(
      (yield* history).filter(([id]) => id >= 78),
      legacyCodeShipMigrationNames.map((name, index) => [index + 78, name] as const),
    );
    assert.isTrue(yield* hasPendingMigrations());

    const executed = yield* runMigrations();

    assert.includeDeepMembers(executed, [
      [54, "PayloadIndexesJsonValid"],
      [55, "RunDemandIndex"],
      [60, "WorkflowParticipantIndexJsonValid"],
      [64, "LiveWorktreeIndexJsonValid"],
    ]);
    assert.deepEqual(yield* codeShipHistory, codeShipMigrationManifest);
    const indexes = new Map(
      (yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'index'`).map(({ name, sql }) => [
        name,
        sql,
      ]),
    );
    for (const name of [
      "orchestration_v2_projection_turn_items_usage_limit_hold_end_idx",
      "orchestration_v2_projection_run_attempts_account_started_idx",
      "orchestration_v2_projection_threads_active_launched_from_idx",
      "orchestration_v2_projection_provider_turns_answered_attempt_idx",
      "orchestration_v2_projection_runs_demand_idx",
      "orchestration_v2_projection_runs_demand_runs_idx",
      "orchestration_v2_projection_threads_live_worktree_idx",
    ]) {
      assert.include(indexes.get(name), "json_valid(payload_json)", name);
    }
    assert.isFalse(yield* hasPendingMigrations());
    assert.deepEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps the side chat purge trigger through upstream migrations that run after it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Upstream ended at 119 when fork 93 put this trigger on its outbox. An upgraded
    // install runs later upstream migrations after it, and a table rebuild drops the trigger.
    yield* runMigrations({ toMigrationInclusive: 119, toCodeShipMigrationInclusive: 93 });
    yield* runMigrations();
    const triggers = yield* sql<{ readonly tbl_name: string }>`
      SELECT tbl_name FROM sqlite_master
      WHERE type = 'trigger' AND name = 'worktree_unused_side_chat_purged'`;
    assert.deepEqual(triggers, [{ tbl_name: "orchestration_v2_effect_outbox" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("refuses to start when a fork ledger id names another migration", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 53 });
    yield* sql`INSERT INTO codeship_migrations (migration_id, name) VALUES (54, 'SomethingElse')`;
    assert.isTrue(yield* hasPendingMigrations());
    const exit = yield* Effect.exit(runMigrations());
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), "codeship:54_SomethingElse (this build: PayloadIndexesJsonValid)");
    assert.deepEqual(
      (yield* codeShipHistory).filter(([id]) => id >= 54),
      [[54, "SomethingElse"]],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rolls back ledger reconciliation if a destination row conflicts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacyCodeShipDatabase(85);
    const before = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
    yield* sql`CREATE TABLE codeship_migrations (migration_id INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT current_timestamp)`;
    yield* sql`INSERT INTO codeship_migrations (migration_id, name) VALUES (8, 'UnknownFork')`;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(reconcileCodeShipMigrationLedger())));
    assert.deepEqual(yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`, before);
    assert.deepEqual(yield* sql`SELECT migration_id, name FROM codeship_migrations`, [
      { migration_id: 8, name: "UnknownFork" },
    ]);
    yield* sql`DROP TABLE codeship_migrations`;
    yield* sql`CREATE TRIGGER fail_ledger_move BEFORE DELETE ON effect_sql_migrations
      WHEN old.migration_id = 80 BEGIN SELECT RAISE(ABORT, 'injected failure'); END`;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(reconcileCodeShipMigrationLedger())));
    assert.deepEqual(yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`, before);
    assert.deepEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'codeship_migrations'`,
      [],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("083 assigns legacy queue holds to a failure only when Stop did not take ownership", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toCodeShipMigrationInclusive: 82 });
    const requestedAt = "2026-12-10T10:01:00.000Z";
    const failedAt = "2026-12-10T10:02:00.000Z";
    for (const { thread, stoppedAt, held, hardWorktree, failureClass, status } of [
      { thread: "failure", stoppedAt: null, held: { queueHeld: true } },
      { thread: "old-stop", stoppedAt: "2026-12-10T10:00:00.000Z", held: { queueHeld: true } },
      { thread: "new-stop", stoppedAt: "2026-12-10T10:01:30.000Z", held: { queueHeld: true } },
      { thread: "restart", stoppedAt: null, held: { queueHeld: true, queueHeldByRestart: true } },
      { thread: "released", stoppedAt: null, held: { queueHeld: false } },
      { thread: "hard-worktree", stoppedAt: null, held: { queueHeld: true }, hardWorktree: true },
      {
        thread: "other-error",
        stoppedAt: null,
        held: { queueHeld: true },
        failureClass: "provider_error",
      },
      { thread: "completed", stoppedAt: null, held: { queueHeld: true }, status: "completed" },
      { thread: "disabled-provider", stoppedAt: null, held: { queueHeld: true } },
    ]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${thread}, ${`project:${thread}`}, ${thread}, 'codex', 'full-access', 'default', ${requestedAt}, ${failedAt},
          ${JSON.stringify({ worktreePath: hardWorktree ? null : "/worktree" })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES
          (${`failed:${thread}`}, ${thread}, 1, 'codex', ${status ?? "failed"}, ${requestedAt}, ${failedAt}, ${JSON.stringify(hardWorktree ? { workspacePreparation: { type: "worktree" }, startedAt: null } : {})}),
          (${`queued:${thread}`}, ${thread}, 2, 'codex', 'queued', ${requestedAt}, NULL, ${JSON.stringify(held)})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          (${`error:${thread}`}, ${thread}, ${`failed:${thread}`}, 1, 'error', 'failed', ${failedAt},
            ${JSON.stringify({ failure: { class: failureClass ?? "transport_error" } })})
      `;
      if (stoppedAt !== null) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
          VALUES
            (${`stop:${thread}`}, ${thread}, ${`older:${thread}`}, 2, 'run_interrupt_request',
             'completed', ${stoppedAt}, ${JSON.stringify({ startedAt: stoppedAt })})
        `;
      }
    }
    yield* runMigrations().pipe(
      Effect.provideService(
        FailureQueueMigrationSettings,
        Effect.succeed({
          providerInstances: {},
          projectSettingsOverrides: {
            [ProjectId.make("project:disabled-provider")]: {
              providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
            },
          },
        }),
      ),
    );
    const holds = yield* sql<{ readonly thread_id: string; readonly owner: string | null }>`
      SELECT thread_id, json_extract(payload_json, '$.queueHeldByFailure') AS owner
      FROM orchestration_v2_projection_runs WHERE status = 'queued' ORDER BY thread_id
    `;
    assert.deepEqual(holds, [
      { thread_id: "completed", owner: null },
      { thread_id: "disabled-provider", owner: null },
      { thread_id: "failure", owner: "failed:failure" },
      { thread_id: "hard-worktree", owner: null },
      { thread_id: "new-stop", owner: null },
      { thread_id: "old-stop", owner: "failed:old-stop" },
      { thread_id: "other-error", owner: null },
      { thread_id: "released", owner: null },
      { thread_id: "restart", owner: null },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("creates scheduled_task_no_model in CodeShip migration 116 without service init", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_no_model'
    `;
    assert.deepEqual(tables, [{ name: "scheduled_task_no_model" }]);
    const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM codeship_migrations WHERE migration_id = 116
    `;
    assert.deepEqual(ledger, [{ migration_id: 116, name: "ScheduledTaskNoModel" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
