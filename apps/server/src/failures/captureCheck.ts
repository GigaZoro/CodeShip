// @effect-diagnostics nodeBuiltinImport:off -- Native read-only ledger, with the write drills confined to a temporary in-memory database.
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import { failureSchema } from "./ledger.ts";
import { writeReport } from "./report.ts";
import { receiptPage } from "./receipts.ts";
import { identifyFailureCause } from "./causeKey.ts";
import { ownsLandingReceipt, requiredOperation } from "./requiredOperation.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function exercise(source: NodeSqlite.DatabaseSync, stamp: string) {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation);`);
  // Check installed trigger definitions, but only execute SQL from the shipped migrations.
  const installed = source.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
  for (const sql of failureSchema) {
    const name = /^CREATE TRIGGER (\w+)/.exec(sql)?.[1];
    if (name && installed.get(name)?.sql !== sql.trim()) continue;
    db.exec(sql);
  }
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES('drill','t','run',?,'failed','error',?)",
  ).run(stamp, '{"failure":{"code":"drill_session"}}');
  db.prepare("INSERT INTO command_runs VALUES('drill','t','running',NULL,?,'delivery')").run(stamp);
  db.exec("UPDATE command_runs SET status='exited',exit_code=1");
  db.prepare("INSERT INTO scheduled_task_runs VALUES('drill','t',?,'running',?)").run(stamp, stamp);
  db.exec("UPDATE scheduled_task_runs SET outcome='failed'");
  for (const [stage, kind] of [
    ["stall", "stall"],
    ["pre_push", "required_operation_failed"],
  ] as const) {
    writeReport(db, {
      attemptId: "drill:" + stage,
      producer: "drill",
      stage,
      class: kind,
      code: "drill_" + stage,
      occurredAt: stamp,
    });
  }
  const page = receiptPage(db, 0);
  const detected = (component: string, operation: string, code: string, kind: string) => {
    const key = identifyFailureCause({ component, operation, code })?.key.slice(5);
    return (
      page.receipts.filter((r) => r.kind === kind && r.cause === key && r.at === Date.parse(stamp))
        .length === 1
    );
  };
  return {
    session: detected("codeship", "error", "drill_session", "runtime"),
    required: detected("codeship", "delivery", "exited", "gate"),
    schedule: detected("codeship", "scheduled_final", "scheduled_run_failed", "schedule"),
    stall: detected("drill", "stall", "drill_stall", "stall"),
    gate: detected("drill", "pre_push", "drill_pre_push", "gate"),
  };
}

// Select expected failures from the operations themselves, including operations lacking any ledger row.
export function checkCapture(db: NodeSqlite.DatabaseSync, now: number) {
  const from = iso(now - 7 * 86400000),
    until = iso(now - 300000);
  const drills = exercise(db, iso(now));
  let expected = 0,
    observed = 0;
  const count = (found: boolean) => {
    expected++;
    if (found) observed++;
  };
  const recorded = db.prepare(
    "SELECT 1 FROM failure_events WHERE attempt_id=? UNION ALL SELECT 1 FROM failure_overflow WHERE attempt_id=? LIMIT 1",
  );
  const seen = (id: string) => Boolean(recorded.get(id, id));
  for (const row of db
    .prepare(`SELECT turn_item_id,CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.retry.attempt') END AS retry
    FROM orchestration_v2_projection_turn_items WHERE updated_at BETWEEN ? AND ?
    AND (type='error' OR (status='failed' AND type<>'command_execution')) ORDER BY updated_at DESC LIMIT 100`)
    .all(from, until)) {
    const id = String(row.turn_item_id);
    count(
      seen(
        typeof row.retry === "number" && row.retry > 0
          ? "turn-retry:" + JSON.stringify([id, row.retry])
          : "turn:" + id,
      ),
    );
  }
  for (const row of db
    .prepare(`SELECT run_id,started_at FROM scheduled_task_runs
    WHERE outcome='failed' AND completed_at BETWEEN ? AND ? ORDER BY completed_at DESC LIMIT 100`)
    .all(from, until)) {
    count(seen("schedule:" + String(row.run_id) + ":" + String(row.started_at)));
  }
  for (const row of db
    .prepare(`SELECT task_id,command FROM command_runs WHERE ended_at BETWEEN ? AND ?
    AND (status IN ('lost','timed_out') OR (status='exited' AND exit_code<>0)) ORDER BY ended_at DESC LIMIT 256`)
    .all(from, until)) {
    const text = String(row.command),
      key = String(row.task_id);
    if (requiredOperation(text)) count(seen("command:" + key));
    else if (ownsLandingReceipt(text)) {
      count(seen("landing:" + NodeCrypto.createHash("sha256").update(key).digest("hex")));
    }
  }
  const children = db
    .prepare(`SELECT subagent_id,thread_id,run_id FROM orchestration_v2_projection_subagents
    WHERE status='failed' AND completed_at BETWEEN ? AND ? ORDER BY completed_at DESC LIMIT 100`)
    .all(from, until);
  if (children.length) {
    const evidence = db.prepare(`SELECT 1 FROM failure_events WHERE ingested_at>=?
      AND json_extract(evidence,'$.threadId')=? AND json_extract(evidence,'$.runId')=?
      AND (json_extract(evidence,'$.taskId')=? OR json_extract(evidence,'$.turnItemId')=?) LIMIT 1`);
    for (const child of children)
      count(
        Boolean(
          evidence.get(
            from,
            child.thread_id!,
            child.run_id!,
            child.subagent_id!,
            child.subagent_id!,
          ),
        ),
      );
  }
  return { drills, coverage: { expected, observed } };
}

export function captureAudit(path: string, now: number) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 5000 });
  return checkCapture(db, now);
}
