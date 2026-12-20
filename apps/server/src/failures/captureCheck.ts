// @effect-diagnostics nodeBuiltinImport:off -- Native read-only ledger, with the write drills confined to a temporary in-memory database.
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import {
  commandFailureSql,
  delegateTurnSql,
  failedTurnSql,
  failureSchema,
  ledgerStateSchema,
  scheduleAttemptSql,
  subagentAttemptSql,
  subagentReceiptSql,
  turnAttemptSql,
} from "./ledger.ts";
import { writeReport } from "./report.ts";
import { receiptPage } from "./receipts.ts";
import { identifyFailureCause } from "./causeKey.ts";
import { landingAttemptRef } from "./requiredOperation.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function exercise(source: NodeSqlite.DatabaseSync, stamp: string) {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id,run_id,updated_at,status,type,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,provider,provider_instance_id,payload_json);
    CREATE TABLE scheduled_task_runs(run_id,thread_id,started_at,outcome,completed_at);
    CREATE TABLE command_runs(task_id,thread_id,status,exit_code,ended_at,required_operation,lost_reason);
    CREATE TABLE orchestration_v2_projection_subagents(subagent_id TEXT PRIMARY KEY,thread_id,run_id,origin,child_thread_id,
      status,provider,provider_instance_id,started_at,completed_at,updated_at,payload_json);`);
  // Check installed trigger definitions, but only execute SQL from the shipped migrations.
  const installed = source.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
  const missing = new Set<string>();
  for (const sql of [...failureSchema, ...ledgerStateSchema]) {
    const name = /^CREATE TRIGGER (\w+)/.exec(sql)?.[1];
    if (name && installed.get(name)?.sql !== sql.trim()) missing.add(name);
    db.exec(sql);
  }
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES('drill','t','run',?,'failed','error',?)",
  ).run(stamp, '{"failure":{"code":"drill_session"}}');
  db.prepare("INSERT INTO command_runs VALUES('drill','t','running',NULL,?,'delivery',NULL)").run(
    stamp,
  );
  db.exec("UPDATE command_runs SET status='exited',exit_code=1");
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES('card','t','run',?,'failed','subagent',?)",
  ).run(stamp, '{"origin":"app_owned","command":{"command":"probe"},"subagentId":"drill"}');
  db.prepare(
    "INSERT INTO orchestration_v2_projection_subagents VALUES('delegate','t',NULL,'provider_native','child','running',NULL,NULL,?,NULL,?,'{}')",
  ).run(stamp, stamp);
  db.prepare("UPDATE orchestration_v2_projection_subagents SET status='failed',completed_at=?").run(
    stamp,
  );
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
  // Every drill needs retention evidence. Without it the relay acknowledges past a pruned prefix.
  const oldest = Number(db.prepare("SELECT min(seq) AS seq FROM failure_events").get()?.seq);
  db.prepare("DELETE FROM failure_events WHERE seq=?").run(oldest);
  const retained =
    !missing.has("failure_event_pruned") &&
    Boolean(
      source
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='failure_ledger_state'")
        .get(),
    ) &&
    typeof source.prepare("SELECT generation FROM failure_ledger_state WHERE id=1").get()
      ?.generation === "string" &&
    receiptPage(db, 0).prunedThrough === oldest;
  const detected = (component: string, operation: string, code: string, kind: string) => {
    const key = identifyFailureCause({ component, operation, code })?.key.slice(5);
    return (
      retained &&
      !missing.has("failure_event_admission") &&
      !missing.has("failure_event_compact") &&
      page.receipts.filter((r) => r.kind === kind && r.cause === key && r.at === Date.parse(stamp))
        .length === 1
    );
  };
  return {
    session:
      !missing.has("failure_turn_0") &&
      !missing.has("failure_turn_1") &&
      [
        "failure_subagent_0",
        "failure_subagent_1",
        "failure_subagent_item_0",
        "failure_subagent_item_1",
      ].every((name) => !missing.has(name)) &&
      detected("codeship", "error", "drill_session", "runtime") &&
      detected("codeship", "subagent", "subagent_failed", "runtime"),
    required:
      !missing.has("failure_required_command") &&
      !db.prepare("SELECT 1 FROM failure_events WHERE attempt_id='turn:card'").get() &&
      detected("codeship", "delivery", "exited", "gate"),
    schedule:
      !missing.has("failure_schedule_terminal") &&
      detected("codeship", "scheduled_final", "scheduled_run_failed", "schedule"),
    stall: detected("drill", "stall", "drill_stall", "stall"),
    gate: detected("drill", "pre_push", "drill_pre_push", "gate"),
  };
}

// Select expected failures from the operations themselves, including operations lacking any ledger row.
export function checkCapture(db: NodeSqlite.DatabaseSync, now: number) {
  const from = iso(now - 7 * 86400000),
    until = iso(now - 300000);
  const drills = exercise(db, iso(now));
  const attempts = new Set<string>();
  const recorded = db.prepare(
    "SELECT 1 FROM failure_events WHERE attempt_id=? AND class<>'pipeline'",
  );
  const seen = (id: string) => Boolean(recorded.get(id));
  // Only projection failures were backfilled. Commands and schedules before installation had no receipt contract.
  const installed = db
    .prepare(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',created_at) AS at FROM codeship_migrations WHERE name='FailureLedger'",
    )
    .get()?.at;
  if (typeof installed !== "string") throw new Error("Missing failure ledger installation time.");
  const since = installed > from ? installed : from;
  // Sample commands separately so a burst cannot displace delegate failures. Use the
  // producer's ownership fields independently of the ledger's attempt classification.
  const card = `CASE WHEN i.type='subagent' AND json_valid(i.payload_json) THEN
      json_extract(i.payload_json,'$.origin')='app_owned'
      AND json_type(i.payload_json,'$.command')='object'
      AND json_extract(i.payload_json,'$.childThreadId') IS NULL
      AND json_extract(i.payload_json,'$.remoteChild') IS NULL END`;
  for (const row of db
    .prepare(`SELECT coalesce(${subagentReceiptSql},${turnAttemptSql}) AS attempt FROM orchestration_v2_projection_turn_items i
    WHERE i.rowid > (SELECT max(rowid)-4096 FROM orchestration_v2_projection_turn_items)
      AND i.updated_at BETWEEN ? AND ? AND (${failedTurnSql}) AND (${card}) IS NOT TRUE
    ORDER BY i.updated_at DESC LIMIT 100`)
    .all(from, until))
    attempts.add(String(row.attempt));
  for (const row of db
    .prepare(`SELECT ${scheduleAttemptSql("s")} AS attempt FROM scheduled_task_runs s
    WHERE outcome='failed' AND completed_at BETWEEN ? AND ? ORDER BY completed_at DESC LIMIT 100`)
    .all(since, until))
    attempts.add(String(row.attempt));
  // The relay accepts 556 samples. Cards share the 256 command slots, including
  // commands with no runner row, leaving 100 each for turns, schedules and delegates.
  const commands = new Map<string, boolean>();
  // The original ownership migration could preserve a failed card as a command
  // receipt. Only that same task and thread can stand in for the gate reporter.
  const gateReceipt = db.prepare(`SELECT 1 FROM failure_events WHERE stage='landing' AND (
    (producer='codeship_gate' AND ((attempt_id=? AND class='required_operation_failed')
      OR (attempt_id=? AND class='cancelled'))) OR
    (attempt_id=? AND producer='codeship' AND class='required_operation_failed'
      AND CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.taskId')=?
        AND json_extract(evidence,'$.threadId')=? END)) LIMIT 1`);
  const landingRecorded = (task: string, thread: string) => {
    const ref = landingAttemptRef(task);
    return Boolean(
      gateReceipt.get("landing:" + ref, "landing-conflict:" + ref, "command:" + task, task, thread),
    );
  };
  // This read-only CLI also audits databases that have not yet upgraded to assertion receipts.
  const assertions = db
    .prepare("SELECT 1 FROM pragma_table_info('command_runs') WHERE name='assertion_outcome'")
    .get();
  const declared = assertions ? "c.expected_assertion IS NOT NULL" : "0";
  const fields = `c.required_operation,c.exit_code,${declared} AS declared,
    ${assertions ? "c.assertion_outcome" : "NULL"} AS assertion_outcome`;
  const commandReceipt = db.prepare(`SELECT stage,class,code FROM failure_events
    WHERE attempt_id=? AND producer='codeship'
    AND CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.threadId')=?
      AND json_extract(evidence,'$.taskId')=? END`);
  const commandRecorded = (row: Record<string, unknown>) => {
    const task = String(row.task_id);
    const thread = String(row.thread_id);
    if (row.required_operation === "landing" && row.landing_outcome)
      return landingRecorded(task, thread);
    const event = commandReceipt.get("command:" + task, thread, task);
    if (row.orphan === 1) return event !== undefined || landingRecorded(task, thread);
    if (!event || event.stage !== (row.required_operation ?? "command_run")) return false;
    if (row.required_operation !== null) return event.class === "required_operation_failed";
    if (row.declared === 1 && row.exit_code === 0)
      return (
        row.assertion_outcome === "unexpected_pass" &&
        event.class === "contract_violation" &&
        event.code === "unexpected_pass"
      );
    if (row.assertion_outcome === "matched")
      return (
        row.declared === 1 &&
        row.exit_code === 1 &&
        event.class === "expected_red" &&
        event.code === "assertion_matched"
      );
    return event.class === "command_failed";
  };
  const command = commandFailureSql("c");
  for (const row of db
    .prepare(`SELECT json_extract(i.payload_json,'$.subagentId') task_id,i.thread_id,c.task_id IS NULL AS orphan,${fields}
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN command_runs c ON c.thread_id=i.thread_id AND c.task_id=CASE WHEN json_valid(i.payload_json)
        THEN json_extract(i.payload_json,'$.subagentId') END
      WHERE i.rowid > (SELECT max(rowid)-4096 FROM orchestration_v2_projection_turn_items)
        AND i.type='subagent' AND i.status='failed' AND i.updated_at BETWEEN ? AND ?
        AND (${card}) AND NOT ${command.cli}
      ORDER BY i.updated_at DESC LIMIT 100`)
    .all(from, until)) {
    commands.set(String(row.task_id), commandRecorded(row));
  }

  for (const row of db
    .prepare(`SELECT task_id,thread_id,${fields},
      ${command.landingOutcome} AS landing_outcome FROM command_runs c
    WHERE ended_at BETWEEN ? AND ? AND started_at>=?
    AND (status IN ('lost','timed_out','unstarted') OR (status='exited' AND (exit_code IS NOT 0 OR (${declared})))) ORDER BY ended_at DESC LIMIT 256`)
    .all(since, until, installed)) {
    if (commands.size >= 256) break;
    // A null operation is a frozen classification too. Never reinterpret an old command.
    commands.set(String(row.task_id), commandRecorded(row));
  }

  // A delegate's node id lives in the payload. Its turn item has a separate id and may already be in the sample.
  // A delegate without a turn item still owes its own receipt, so it stays in the denominator,
  // and unresolved delegates take the sample first so newer recorded ones cannot push them out.
  // A failed item that later ended otherwise keeps standing for the failure it recorded.
  for (const child of db
    .prepare(`SELECT own,attempt FROM (SELECT own,recorded,completed_at,CASE WHEN NOT recorded THEN (
      SELECT ${turnAttemptSql} FROM orchestration_v2_projection_turn_items i
      WHERE ${delegateTurnSql("a")} ORDER BY i.status='failed' DESC,i.rowid DESC LIMIT 1
    ) END AS attempt FROM (SELECT thread_id,subagent_id,completed_at,${subagentAttemptSql("a")} AS own,
      EXISTS(SELECT 1 FROM failure_events WHERE attempt_id=${subagentAttemptSql("a")} AND class<>'pipeline') AS recorded
    FROM orchestration_v2_projection_subagents a
    WHERE status='failed' AND completed_at BETWEEN ? AND ?
      AND CASE WHEN origin='app_owned' AND child_thread_id IS NULL AND json_valid(payload_json)
        THEN json_type(payload_json,'$.command')='object' AND json_extract(payload_json,'$.remoteChild') IS NULL
      END IS NOT TRUE) a)
    ORDER BY recorded OR EXISTS(SELECT 1 FROM failure_events WHERE attempt_id=attempt AND class<>'pipeline'),
      completed_at DESC LIMIT 100`)
    .all(from, until)) {
    const own = String(child.own);
    attempts.add(typeof child.attempt === "string" && !seen(own) ? child.attempt : own);
  }
  let observed = 0;
  for (const captured of commands.values()) if (captured) observed++;
  for (const id of attempts) if (seen(id)) observed++;
  return { drills, coverage: { expected: attempts.size + commands.size, observed } };
}

export function captureAudit(path: string, now: number) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true, timeout: 5000 });
  return checkCapture(db, now);
}
