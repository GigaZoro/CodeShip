// @effect-diagnostics nodeBuiltinImport:off -- Exercise the same native SQLite reader as the command.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { freezeTurnIdentities } from "./turnIdentity.ts";
import { identifyFailureCause } from "./causeKey.ts";
import failureTurnIdentity from "../persistence/CodeShipMigrations/086_FailureTurnIdentity.ts";
import { recoverySchema } from "./recovery.ts";
import { failureSchema } from "./ledger.ts";
import { receiptPage } from "./receipts.ts";

function openLedger(filename = ":memory:") {
  const db = new NodeSqlite.DatabaseSync(filename);
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json,thread_id,status,completed_at,requested_at);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at,failover_from,failover_reason);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation,lost_reason);`);
  for (const statement of [...failureSchema, ...recoverySchema]) db.exec(statement);
  return db;
}

const at = "2026-12-02T10:00:00.000Z";
it("reads the page, dead letters and head from one snapshot during a concurrent commit", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "receipt-snapshot-"));
  try {
    const filename = NodePath.join(root, "ledger.sqlite");
    using writer = openLedger(filename);
    writer.exec("PRAGMA journal_mode=WAL");
    using reader = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
    let injected = false;
    const prepare = reader.prepare.bind(reader);
    reader.prepare = (sql) => {
      if (!injected && sql.includes("failure_deadletter")) {
        injected = true;
        writer.exec(`BEGIN;
          INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at) VALUES('concurrent','codeship_gate','landing','required_operation_failed','exit_1','${at}');
          INSERT INTO failure_deadletter VALUES('digest','invalid_report','${at}');
          COMMIT`);
      }
      return prepare(sql);
    };
    const first = receiptPage(reader, 0);
    expect(injected).toBe(true);
    expect(first).toMatchObject({ head: 0, deadLetters: 0, receipts: [] });
    expect(receiptPage(reader, first.head)).toMatchObject({
      head: 1,
      deadLetters: 1,
      receipts: [{ seq: 1 }],
    });
    expect(reader.isTransaction).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("adopts only verified effort mismatches and never exports local diagnostic values", () => {
  using db = openLedger();
  db.exec(
    "INSERT INTO orchestration_v2_projection_runs VALUES('run','codex','private-account','{}','t','running',NULL,'2026-12-02T10:00:00.000Z')",
  );
  const insert = db.prepare(
    `INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'private-thread','run',?,'failed','error',?)`,
  );
  for (const [index, catalogAdvertised] of [true, false, undefined].entries()) {
    insert.run(
      String(index),
      at,
      JSON.stringify({
        failure: {
          code: "reasoning_effort_refused",
          catalogAdvertised,
          message: 'The model "example-model" does not support "reasoningEffort=ultra".',
          detail: "/home/private-folder/name",
        },
      }),
    );
  }
  const page = receiptPage(db, 0);
  expect(page.head).toBe(3);
  expect(new Set(page.receipts.map((row) => row.cause)).size).toBe(3);
  expect(page.receipts[0]).toMatchObject({
    kind: "contract",
    cause: NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          "fpv1",
          "delegation",
          "delegate_task",
          "effort",
          "effort_catalog_mismatch",
        ]),
      )
      .digest("hex"),
  });
  expect(JSON.stringify(page)).not.toMatch(/private|example-model|reasoningEffort|ultra/);
  expect(receiptPage(db, 1).receipts).toEqual(page.receipts.slice(1));
  expect(receiptPage(db, 3).receipts).toEqual([]);
  expect(() => receiptPage(db, -1)).toThrow();
});

function withLedgerFile<E>(
  run: (db: NodeSqlite.DatabaseSync) => Effect.Effect<void, E, SqlClient.SqlClient>,
) {
  return Effect.gen(function* () {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "failure-receipts-"));
    const filename = NodePath.join(dir.path, "test.sqlite");
    using db = openLedger(filename);
    yield* run(db).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  });
}

it.effect(
  "keeps the original quoted refusal across retries, recovery and removal of the projection",
  () =>
    withLedgerFile((db) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const freeze = (attempt: number) => freezeTurnIdentities(sql, { item: "same", attempt });
        db.exec(
          "INSERT INTO orchestration_v2_projection_runs VALUES('run','codex','private-account','{}','t','running',NULL,'2026-12-02T10:00:00.000Z')",
        );
        const record = db.prepare(
          `INSERT INTO orchestration_v2_projection_turn_items VALUES('same','t','run',?,'running','error',?)
     ON CONFLICT(turn_item_id) DO UPDATE SET payload_json=excluded.payload_json`,
        );
        const failure = (attempt: number, catalogAdvertised: boolean) =>
          JSON.stringify({
            retry: { attempt },
            failure: {
              class: "provider_error",
              code: "option_not_supported",
              message: 'The model "gpt-6.2-astra" does not support "reasoningEffort=ultra".',
              catalogAdvertised,
            },
          });
        record.run(at, failure(1, true));
        yield* freeze(1);
        const first = receiptPage(db, 0).receipts[0];
        expect(first).toMatchObject({
          kind: "contract",
          cause: NodeCrypto.createHash("sha256")
            .update(
              JSON.stringify([
                "fpv1",
                "delegation",
                "delegate_task",
                "effort",
                "effort_catalog_mismatch",
              ]),
            )
            .digest("hex"),
        });
        record.run(at, failure(2, false));
        yield* freeze(2);
        db.exec("UPDATE orchestration_v2_projection_turn_items SET status='completed'");
        const { receipts } = receiptPage(db, 0);
        expect(receipts[0]).toEqual(first);
        expect(receipts[1]?.cause).not.toEqual(first?.cause);
        expect(receipts[2]).toMatchObject({ kind: "heal", cause: receipts[1]?.cause });
        db.exec("DELETE FROM orchestration_v2_projection_turn_items");
        expect(receiptPage(db, 0).receipts).toEqual(receipts);
        expect(JSON.stringify(db.prepare("SELECT * FROM failure_events").all())).not.toMatch(
          /astra|ultra/,
        );
        db.exec("DELETE FROM failure_events WHERE class!='heal'");
        expect(receiptPage(db, 0).receipts).toEqual([receipts[2]]);
      }),
    ),
);

it.effect(
  "failureTurnIdentity trusts only the original attempt and timestamp and restores a retained recovery",
  () =>
    withLedgerFile((db) =>
      Effect.gen(function* () {
        db.exec(
          "INSERT INTO orchestration_v2_projection_runs VALUES('run','codex','a','{}','t','running',NULL,'2026-12-02T10:00:00.000Z')",
        );
        const insert =
          db.prepare(`INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'t','run',?,'running','error',?)
    ON CONFLICT(turn_item_id) DO UPDATE SET payload_json=excluded.payload_json`);
        const key = (message: string) =>
          identifyFailureCause({ component: "codeship", operation: "error", message })?.key;
        for (const [item, message, attempt] of [
          ["retry", "overwritten attempt", 1],
          ["retry", "second attempt", 2],
          ["stale", "wrong timestamp", undefined],
          ["match", "correct timestamp", undefined],
        ] as const) {
          insert.run(item, at, JSON.stringify({ failure: { message }, retry: { attempt } }));
        }
        db.exec(`UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-12-02T10:10:00.000Z' WHERE turn_item_id='stale';
    UPDATE orchestration_v2_projection_turn_items SET status='completed' WHERE turn_item_id='retry';
    UPDATE failure_events SET masked_template='[masked]',facets=json_remove(facets,'$.catalogVerdict')`);
        yield* failureTurnIdentity.step(undefined);
        const templates = db
          .prepare("SELECT masked_template FROM failure_events ORDER BY seq")
          .all()
          .map((row) => row.masked_template);
        expect(templates.slice(0, 4)).toEqual([
          "[masked]",
          key("second attempt"),
          "[masked]",
          key("correct timestamp"),
        ]);
        const before = receiptPage(db, 0).receipts.at(-1);
        expect(before).toMatchObject({ kind: "heal", cause: key("second attempt")?.slice(5) });
        db.exec("DELETE FROM failure_events WHERE class!='heal'");
        expect(receiptPage(db, 0).receipts).toEqual([before]);
      }),
    ),
);

it.effect("freezes the same effort refusal formats as the shared classifier", () =>
  withLedgerFile((db) =>
    Effect.gen(function* () {
      db.exec(
        "INSERT INTO orchestration_v2_projection_runs VALUES('run','codex','a','{}','t','running',NULL,'2026-12-02T10:00:00.000Z')",
      );
      const insert = db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'t','run',?,'failed','error',?)",
      );
      const messages = [
        'The model "gpt 5" does not support "reasoningEffort=high".',
        'The model "gpt-5" does not support "reasoningEffort=hi.gh".',
        'model "gpt-5" does not support reasoning_effort=high',
        'The model "gpt-5" does not support "reasoningEffort=high".',
        "does not support reasoningEffort=ultra",
      ];
      for (const [n, message] of messages.entries())
        insert.run(
          String(n),
          at,
          JSON.stringify({
            failure: { code: "option_not_supported", catalogAdvertised: true, message },
          }),
        );
      yield* freezeTurnIdentities(yield* SqlClient.SqlClient, {
        after: 0,
        through: messages.length,
      });
      const receipts = receiptPage(db, 0).receipts;
      // The structured refusal is deterministic even when its text cannot prove the specific effort family.
      expect(receipts.every((row) => row.kind === "contract")).toBe(true);
      expect(receipts.slice(0, 2).every((row) => row.cause !== receipts[2]?.cause)).toBe(true);
      expect(new Set(receipts.slice(2).map((row) => row.cause)).size).toBe(1);
    }),
  ),
);

it.effect("keeps typed provider option evidence through recovery and the historical upgrade", () =>
  withLedgerFile((db) =>
    Effect.gen(function* () {
      db.exec(
        "INSERT INTO orchestration_v2_projection_runs VALUES('run','antigravity','a','{}','t','running',NULL,'2026-12-02T10:00:00.000Z')",
      );
      const insert = db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'t','run',?,'running','error',?)",
      );
      for (const [index, catalogAdvertised] of [true, false, undefined].entries()) {
        insert.run(
          String(index),
          at,
          JSON.stringify({
            retry: { attempt: 1 },
            failure: {
              code: "option_not_supported",
              catalogAdvertised,
              message: "private diagnostic about thought_level",
            },
          }),
        );
      }
      db.exec(
        "UPDATE orchestration_v2_projection_turn_items SET status='completed' WHERE turn_item_id='0'",
      );
      const before = receiptPage(db, 0).receipts;
      expect(new Set(before.map((row) => row.cause)).size).toBe(3);
      expect(before.map((row) => row.kind)).toEqual(["contract", "contract", "contract", "heal"]);
      expect(before[3]?.cause).toBe(before[0]?.cause);
      expect(JSON.stringify(before)).not.toMatch(/private|thought_level|antigravity/);
      db.exec("UPDATE failure_events SET facets=json_remove(facets,'$.catalogVerdict')");
      yield* failureTurnIdentity.step(undefined);
      expect(receiptPage(db, 0).receipts).toEqual(before);
      db.exec("DELETE FROM failure_events WHERE class!='heal'");
      expect(receiptPage(db, 0).receipts).toEqual([before[3]]);
    }),
  ),
);

it("uses the original cause of a heal and keeps an opaque unclassifiable event from blocking the page", () => {
  using db = openLedger();
  const insert =
    db.prepare(`INSERT INTO failure_events(attempt_id,retry_of,producer,stage,class,code,occurred_at,masked_template)
    VALUES(?,?,'server',?,?,?,?,?)`);
  insert.run("one", null, "run", "runtime", "open_session_failed", at, "[masked]");
  insert.run("two", "one", "retry", "heal", "recovered", at, "[masked]");
  insert.run("three", null, "run", "runtime", null, at, "12345");
  insert.run("four", null, "run", "runtime", null, at, "12345");
  insert.run("five", null, "run", "contract_violation", "mcp_is_error", at, "[masked]");
  const { receipts } = receiptPage(db, 0);
  expect(receipts[1]).toMatchObject({ kind: "heal", cause: receipts[0]?.cause });
  expect(receipts[2]?.cause).not.toEqual(receipts[3]?.cause);
  expect(receipts[4]?.kind).toEqual("mcp");
});

it("captures an actual retry recovery once and leaves ordinary success alone", () => {
  using db = openLedger();
  const insert = db.prepare(
    `INSERT INTO orchestration_v2_projection_turn_items VALUES(?,'t','run',?,'running','error',?)`,
  );
  for (const [index, failureClass] of ["provider_error", "usage_limit"].entries()) {
    insert.run(
      String(index),
      at,
      JSON.stringify({
        failure: { class: failureClass, code: "disconnected" },
        retry: { attempt: 1 },
      }),
    );
  }
  db.exec("UPDATE orchestration_v2_projection_turn_items SET status='completed'");
  db.exec("UPDATE orchestration_v2_projection_turn_items SET status='completed'");
  const { receipts } = receiptPage(db, 0);
  expect(receipts.filter((x) => x.kind === "heal")).toHaveLength(1);
  expect(receipts.filter((x) => x.kind === "rotation")).toHaveLength(1);
  expect(receipts.find((x) => x.kind === "heal")?.cause).toBe(receipts[0]?.cause);
});

it("separates account rotation from schedule recovery and ignores ordinary runs", () => {
  using db = openLedger();
  db.exec(`INSERT INTO scheduled_task_runs VALUES('a','t','${at}','running',NULL,'private','usageLimit'),
    ('b','t','${at}','running',NULL,'private','unavailable'),('c','t','${at}','running',NULL,NULL,NULL);
    UPDATE scheduled_task_runs SET outcome='succeeded';
    INSERT INTO orchestration_v2_projection_runs VALUES('run','codex','private','{"autoRouteRefusals":[{}]}','t','running',NULL,'${at}');
    UPDATE orchestration_v2_projection_runs SET status='completed';`);
  const page = receiptPage(db, 0);
  expect(page.receipts.map((row) => row.kind)).toEqual(["rotation", "heal", "rotation"]);
  expect(JSON.stringify(page)).not.toContain("private");
});

it("advances past malformed historical events, keeps opaque source identities and never regresses a retained cursor", () => {
  using db = openLedger();
  const insert = db.prepare(
    "INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,environment) VALUES(?,'codeship',?,'runtime','refused',?,?)",
  );
  const config = "c".repeat(40);
  for (const [i, stamp] of [
    at,
    "2026-02-30T00:00:00.000Z",
    "2026-12-01T25:00:00.000Z",
    at,
    at,
  ].entries()) {
    insert.run(
      "attempt" + i,
      i === 3 ? "x".repeat(129) : "gate",
      stamp,
      JSON.stringify({ agentConfigSha: config }),
    );
  }
  const page = receiptPage(db, 0);
  expect(page.receipts.map((row) => row.kind)).toEqual([
    "runtime",
    "pipeline",
    "pipeline",
    "pipeline",
    "runtime",
  ]);
  expect(page.receipts[4]).toMatchObject({ config });
  expect(page.receipts.every((row) => Number.isSafeInteger(row.at))).toBe(true);
  expect(page.source).not.toEqual(
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify(["machine", "host"]))
      .digest("hex"),
  );
  expect(receiptPage(db, 0).source).toBe(page.source);
  expect(receiptPage(db, 1).receipts).toEqual(page.receipts.slice(1));
  db.exec("DELETE FROM failure_events");
  expect(receiptPage(db, 5)).toMatchObject({ head: 5, receipts: [] });
});

function openAuditLedger() {
  const db = openLedger();
  db.exec(
    `ALTER TABLE command_runs ADD COLUMN command TEXT;
    ALTER TABLE command_runs ADD COLUMN started_at TEXT DEFAULT '${at}';
    CREATE TABLE codeship_migrations(name,created_at);
    INSERT INTO codeship_migrations VALUES('FailureLedger','2026-12-02 09:00:00');
    CREATE TABLE orchestration_v2_projection_subagents(subagent_id,thread_id,run_id,completed_at,status)`,
  );
  return db;
}

it("counts the real failed subagent turn once and detects a missing projection in a different thread", async () => {
  const { checkCapture } = await import("./captureCheck.ts");
  using db = openAuditLedger();
  const now = Date.parse(at) + 600000;
  db.exec(`INSERT INTO orchestration_v2_projection_subagents VALUES('node:delegated-task:cmd','chat','run','${at}','failed');
    INSERT INTO orchestration_v2_projection_turn_items VALUES('turn-item:delegated-task:cmd','chat','run','${at}','failed','subagent',
      '{"subagentId":"node:delegated-task:cmd","retry":{"attempt":2}}')`);
  expect(checkCapture(db, now).coverage).toEqual({ expected: 1, observed: 1 });
  db.exec(
    `INSERT INTO orchestration_v2_projection_subagents VALUES('node:delegated-task:cmd','other',NULL,'${at}','failed')`,
  );
  expect(checkCapture(db, now).coverage).toEqual({ expected: 2, observed: 1 });
});

it("recognizes a watched landing receipt and detects a missing admission trigger", async () => {
  const { checkCapture } = await import("./captureCheck.ts");
  using db = openAuditLedger();
  const now = Date.parse(at) + 600000;
  const ref = NodeCrypto.createHash("sha256").update("node:delegated-task:cmd").digest("hex");
  db.exec(`INSERT INTO command_runs VALUES('node:delegated-task:cmd','chat','exited',1,'${at}','landing',NULL,'node .github/scripts/landing-turn.cjs land','${at}');
    INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at) VALUES('landing:${ref}','codeship_gate','landing','required_operation_failed','exit_1','${at}')`);
  expect(checkCapture(db, now).coverage).toEqual({ expected: 1, observed: 1 });
  db.exec(`INSERT INTO command_runs VALUES
    ('deadline','chat','running',NULL,'${at}','landing',NULL,'node .github/scripts/landing-turn.cjs land','${at}'),
    ('lost','chat','running',NULL,'${at}','landing','no-pid','node .github/scripts/landing-turn.cjs land','${at}'),
    ('before','chat','exited',1,'${at}',NULL,NULL,'node .github/scripts/landing-turn.cjs land','2026-12-02T08:30:00.000Z');
    UPDATE command_runs SET status='timed_out' WHERE task_id='deadline';
    UPDATE command_runs SET status='lost' WHERE task_id='lost'`);
  expect(checkCapture(db, now).coverage).toEqual({ expected: 2, observed: 2 });
  db.exec(
    "UPDATE failure_events SET attempt_id=replace(attempt_id,'landing:', 'landing-conflict:'),class='cancelled' WHERE stage='landing' AND producer='codeship_gate'",
  );
  expect(checkCapture(db, now).coverage).toEqual({ expected: 2, observed: 2 });
  db.exec("DROP TRIGGER failure_event_admission");
  expect(Object.values(checkCapture(db, now).drills)).toContain(false);
});

it("tests five production capture paths without writing a drill to the monitored database", async () => {
  const { checkCapture } = await import("./captureCheck.ts");
  using db = openAuditLedger();
  const report = checkCapture(db, Date.parse(at));
  expect(report.drills).toEqual({
    session: true,
    required: true,
    schedule: true,
    stall: true,
    gate: true,
  });
  expect(report.coverage).toEqual({ expected: 0, observed: 0 });
  expect(db.prepare("SELECT count(*) n FROM failure_events").get()?.n).toBe(0);
});

it("independently finds failed producers even when a ledger trigger is missing", async () => {
  const { checkCapture } = await import("./captureCheck.ts");
  using db = openAuditLedger();
  db.exec(`INSERT INTO command_runs VALUES('task','chat','running',NULL,'${at}','repository_gate',NULL,'vp run check:changed','${at}');
    UPDATE command_runs SET status='exited',exit_code=1;
    DROP TRIGGER failure_turn_0;
    INSERT INTO orchestration_v2_projection_turn_items VALUES('private','private',NULL,'${at}','failed','error','{}');
    INSERT INTO scheduled_task_runs VALUES('schedule','private','${at}','running','${at}',NULL,NULL);
    UPDATE scheduled_task_runs SET outcome='failed';
    INSERT INTO orchestration_v2_projection_subagents VALUES('node:delegated-task:missing','private',NULL,'${at}','failed');
    INSERT INTO command_runs VALUES('other','chat','exited',1,'${at}',NULL,NULL,'vp test run exploratory','${at}');
    INSERT INTO command_runs VALUES('unreported','chat','exited',1,'${at}',NULL,NULL,'node .github/scripts/landing-turn.cjs land','${at}');`);
  const report = checkCapture(db, Date.parse(at) + 600000);
  expect(report.coverage).toEqual({ expected: 5, observed: 2 });
  expect(JSON.stringify(report)).not.toMatch(/chat|private|exploratory/);
  expect(report.drills.session).toBe(false);
});
