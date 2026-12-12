// @effect-diagnostics nodeBuiltinImport:off -- Exercise the same native SQLite reader as the command.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import { recoverySchema } from "./recovery.ts";
import { failureSchema } from "./ledger.ts";
import { receiptPage } from "./receipts.ts";

function openLedger() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json,thread_id,status,completed_at,requested_at);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at,failover_from,failover_reason);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation);`);
  for (const statement of [...failureSchema, ...recoverySchema]) db.exec(statement);
  return db;
}

const at = "2026-12-02T10:00:00.000Z";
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
  const page = receiptPage(db, "private-machine", 0);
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
  expect(receiptPage(db, "private-machine", 1).receipts).toEqual(page.receipts.slice(1));
  expect(receiptPage(db, "private-machine", 3).receipts).toEqual([]);
  expect(() => receiptPage(db, "private-machine", -1)).toThrow();
});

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
  const { receipts } = receiptPage(db, "local", 0);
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
  const { receipts } = receiptPage(db, "local", 0);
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
  const page = receiptPage(db, "local", 0);
  expect(page.receipts.map((row) => row.kind)).toEqual(["rotation", "heal", "rotation"]);
  expect(JSON.stringify(page)).not.toContain("private");
});
