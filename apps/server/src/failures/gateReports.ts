import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { isoTime } from "./failureExport.ts";
import { landingAttemptRef } from "./requiredOperation.ts";

const gateReport = Schema.Struct({
  attemptId: Schema.String.check(
    Schema.isPattern(
      /^(?:landing(?:-conflict)?:[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/,
    ),
  ),
  producer: Schema.Literal("codeship_gate"),
  stage: Schema.Literals(["landing", "pre_push"]),
  class: Schema.Literals(["required_operation_failed", "cancelled"]),
  code: Schema.String.check(Schema.isPattern(/^exit_[1-9][0-9]{0,2}$/)),
  occurredAt: Schema.String.check(Schema.makeFilter((value) => isoTime(value) === value)),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(gateReport), {
  onExcessProperty: "error",
});
type GateReport = typeof gateReport.Type;
const maxReportBytes = 1024;

const readReport = Effect.fn("GateReports.read")(function* (
  fs: FileSystem.FileSystem,
  file: string,
) {
  const stat = yield* fs.lstat(file);
  if (stat.type !== "File" || stat.size > maxReportBytes) return null;
  const handle = yield* fs.open(file, { flag: "r" });
  const bytes = Option.getOrUndefined(yield* handle.readAlloc(maxReportBytes + 1));
  if (!bytes || bytes.length !== Number(stat.size)) return null;
  const report = Option.getOrUndefined(decode(new TextDecoder().decode(bytes)));
  if (
    !report ||
    (report.class === "cancelled") !== report.attemptId.startsWith("landing-conflict:") ||
    (report.stage !== "landing" && report.attemptId.includes(":"))
  )
    return null;
  return report;
}, Effect.scoped);

const reportSlots = Effect.fn("GateReports.slots")(function* (
  fs: FileSystem.FileSystem,
  folder: string,
) {
  const directory = yield* fs.lstat(folder).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (!directory) return [];
  if (directory.type !== "Directory") {
    yield* Effect.logError("gate-report.invalid-directory");
    return [];
  }
  return (yield* fs.readDirectory(folder)).filter(
    (name) =>
      name === "overflow" ||
      (/^(?:0|[1-9]\d{0,2})\.json$/.test(name) && Number.parseInt(name, 10) < 256),
  );
});

// An earlier runner supplied an attempt id but no command-local report path. The
// migration may roll back, so only the normal drain can acknowledge these files.
export const queuedLandingReports = Effect.fn("GateReports.queuedLandings")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
) {
  const folder = path.join(stateDir, "gate-reports");
  const reports = new Map<string, GateReport>();
  const slots = yield* reportSlots(fs, folder).pipe(
    Effect.catch(() => Effect.logError("gate-report.list-failed").pipe(Effect.as([]))),
  );
  for (const name of slots) {
    if (name === "overflow") continue;
    const pending = yield* readReport(fs, path.join(folder, name)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (pending?.stage === "landing" && pending.attemptId.startsWith("landing")) {
      reports.set(pending.attemptId, pending);
    }
  }
  return (taskId: string) => {
    const ref = landingAttemptRef(taskId);
    return reports.get("landing:" + ref) ?? reports.get("landing-conflict:" + ref);
  };
});

export const readLandingReport = Effect.fn("GateReports.readLanding")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  file: string,
  taskId: string,
) {
  const report = yield* readReport(fs, file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.catch(() =>
      Effect.logError("gate-report.read-failed", { taskId }).pipe(Effect.as(undefined)),
    ),
  );
  if (report === undefined) return (yield* queuedLandingReports(fs, path, stateDir))(taskId);
  if (
    report?.stage === "landing" &&
    report.attemptId ===
      (report.class === "cancelled" ? "landing-conflict:" : "landing:") + landingAttemptRef(taskId)
  )
    return report;
  yield* Effect.logError("gate-report.invalid-landing", { taskId });
  return undefined;
});

interface LandingEnd {
  readonly task_id: string;
  readonly thread_id: string;
  readonly ended_at: string | null;
  readonly exit_code: number | null;
}

// A pre-upgrade CLI may already have committed either disposition. The command's nonzero
// exit proves a failed operation, never whether a push took effect. No command is replayed.
export const recordLandingEnd = Effect.fn("GateReports.recordLandingEnd")(function* (
  sql: SqlClient.SqlClient,
  row: LandingEnd,
  report?: GateReport,
) {
  if (!report && row.exit_code === 0) return;
  const ref = landingAttemptRef(row.task_id);
  const attempt = "landing:" + ref;
  const conflict = "landing-conflict:" + ref;
  yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
    SELECT ${report?.attemptId ?? attempt},'codeship_gate','landing',${report?.class ?? "required_operation_failed"},
      ${report?.code ?? (row.exit_code === null ? "launch_unconfirmed" : "missing_gate_report")},
      coalesce(${report?.occurredAt ?? row.ended_at},strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      json_object('threadId',${row.thread_id},'taskId',${row.task_id})
    WHERE NOT EXISTS (SELECT 1 FROM failure_events WHERE attempt_id IN (${attempt},${conflict}) OR
      (attempt_id=${"command:" + row.task_id} AND producer='codeship' AND stage='landing' AND class='required_operation_failed'
        AND CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.threadId')=${row.thread_id}
          AND json_extract(evidence,'$.taskId')=${row.task_id} END))
    ON CONFLICT(attempt_id) DO NOTHING`;
});

const quarantine = (sql: SqlClient.SqlClient, reason: string, slot: string) =>
  sql`INSERT INTO failure_deadletter(digest,reason,quarantined_at)
    VALUES(${"gate:" + slot},${reason},strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(digest) DO UPDATE SET reason=excluded.reason,quarantined_at=excluded.quarantined_at`;

// Only the server drains the bounded slots. An interrupted acknowledgement leaves a
// duplicate delivery of the very same attempt, never another operation.
export const drainGateReports = Effect.fn("GateReports.drain")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  sql: SqlClient.SqlClient,
  stateDir: string,
) {
  const folder = path.join(stateDir, "gate-reports");
  for (const name of yield* reportSlots(fs, folder)) {
    const file = path.join(folder, name);
    yield* Effect.gen(function* () {
      const row = name === "overflow" ? null : yield* readReport(fs, file);
      if (row === null) {
        // Exclusive creation reserves a slot before writing its bytes.
        const stat = yield* fs.lstat(file);
        if (stat.type !== "File")
          return yield* Effect.logError("gate-report.invalid-slot", { name });
        const modified = Option.getOrUndefined(stat.mtime);
        if (
          name !== "overflow" &&
          modified &&
          (yield* Clock.currentTimeMillis) - modified.getTime() < 60_000
        )
          return;
        yield* quarantine(
          sql,
          name === "overflow" ? "gate_queue_full" : "invalid_gate_report",
          name,
        );
      } else {
        yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at)
          VALUES(${row.attemptId},${row.producer},${row.stage},${row.class},${row.code},${row.occurredAt})
          ON CONFLICT(attempt_id) DO NOTHING`;
        const [recorded] = yield* sql`SELECT 1 FROM failure_events WHERE attempt_id=${row.attemptId}
          AND producer=${row.producer} AND stage=${row.stage} AND class=${row.class}
          AND code=${row.code} AND occurred_at=${row.occurredAt}`;
        if (!recorded) yield* quarantine(sql, "gate_report_collision", name);
      }
      yield* fs.remove(file);
    }).pipe(Effect.catch(() => Effect.logError("gate-report.delivery-failed", { name })));
  }
});
