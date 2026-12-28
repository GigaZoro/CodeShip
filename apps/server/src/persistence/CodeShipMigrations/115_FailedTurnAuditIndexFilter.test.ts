// @effect-diagnostics nodeBuiltinImport:off -- Opens migrated SQLite temp files directly to exercise checkCapture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { checkCapture } from "../../failures/captureCheck.ts";
import {
  auditCardFlag,
  delegateSubagentIdExpr,
  failedTurnAuditExpr,
  turnAttemptExpr,
} from "../../failures/ledger.ts";
import { runMigrations } from "../Migrations.ts";

const AUDIT_INDEX = "orchestration_v2_projection_turn_items_failed_audit_idx";
const AUDIT_NOW = Date.parse("2026-12-28T12:00:00.000Z");

const releasedFailedTurnExpr = (p: "" | "i.") => `${p}type='error' OR ${p}status = 'failed'
  OR (${p}type = 'dynamic_tool' AND ${p}status = 'completed' AND
    CASE WHEN json_valid(${p}payload_json) THEN json_type(${p}payload_json,'$.output.isError') END = 'true')`;

const releasedAuditIndexSql = `
  CREATE INDEX ${AUDIT_INDEX}
  ON orchestration_v2_projection_turn_items(
    ${auditCardFlag("")}, updated_at DESC, type, status, thread_id,
    ${delegateSubagentIdExpr()}, ${turnAttemptExpr("")}
  )
  WHERE ${releasedFailedTurnExpr("")}
`;

const auditIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ${AUDIT_INDEX}`;
});

const upgradeFrom114With = Effect.fnUntraced(function* (index: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toCodeShipMigrationInclusive: 114 });
  const newDatabaseIndex = yield* auditIndex;
  yield* sql.unsafe(`DROP INDEX ${AUDIT_INDEX}`);
  yield* sql.unsafe(index);
  yield* runMigrations();
  return { newDatabaseIndex, upgradedIndex: yield* auditIndex };
});

it.effect("115 replaces the released audit index with the one a new database gets", () =>
  Effect.gen(function* () {
    const { newDatabaseIndex, upgradedIndex } = yield* upgradeFrom114With(releasedAuditIndexSql);

    assert.deepEqual(upgradedIndex, newDatabaseIndex);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("115 does not build an index that already has the corrected filter again", () =>
  Effect.gen(function* () {
    const corrected = `CREATE INDEX ${AUDIT_INDEX} ON orchestration_v2_projection_turn_items(thread_id) WHERE ${failedTurnAuditExpr("")}`;

    const { upgradedIndex } = yield* upgradeFrom114With(corrected);

    assert.deepEqual(upgradedIndex, [{ sql: corrected }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("115 upgrade from released 114 preserves captureAudit trigger drill parity", () =>
  Effect.gen(function* () {
    using dir = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "migration-115-"));
    const filename = NodePath.join(dir.path, "statev2.sqlite");

    yield* runMigrations({ toCodeShipMigrationInclusive: 114 }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename })),
    );

    {
      using preDb = new NodeSqlite.DatabaseSync(filename);
      preDb.exec(`DROP INDEX ${AUDIT_INDEX}`);
      preDb.exec(releasedAuditIndexSql);
      const triggers = preDb
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('failure_turn_0', 'failure_turn_1')",
        )
        .all() as Array<{ readonly name: string; readonly sql: string }>;
      assert.lengthOf(triggers, 2);
      for (const trigger of triggers) {
        const preFixSql = trigger.sql.replaceAll(
          failedTurnAuditExpr("i."),
          releasedFailedTurnExpr("i."),
        );
        preDb.exec(`DROP TRIGGER ${trigger.name}`);
        preDb.exec(preFixSql);
      }
    }

    yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

    using db = new NodeSqlite.DatabaseSync(filename);
    db.exec(
      "UPDATE codeship_migrations SET created_at = '2026-12-01 00:00:00' WHERE name = 'FailureLedger'",
    );
    const audit = checkCapture(db, AUDIT_NOW);
    assert.deepEqual(audit.drills, {
      session: true,
      required: true,
      schedule: true,
      stall: true,
      gate: true,
    });
  }),
);
