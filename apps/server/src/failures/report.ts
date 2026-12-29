// @effect-diagnostics nodeBuiltinImport:off -- Local producers can also report before the server starts.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import { isoTime } from "./failureExport.ts";
import { withFailureLedgerDb } from "./sqliteBusy.ts";

const token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/));
const dimension = token.check(Schema.isMaxLength(128));
const instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
  Schema.makeFilter((value) => isoTime(value) !== null),
);
const Report = Schema.Struct({
  attemptId: token,
  retryOf: Schema.optional(token),
  producer: dimension,
  stage: dimension,
  class: token,
  code: Schema.optional(token),
  occurredAt: instant,
  observedAt: Schema.optional(instant),
  facets: Schema.optional(
    Schema.Struct({
      model: Schema.optional(token),
      option: Schema.optional(token),
      provider: Schema.optional(token),
      accountAlias: Schema.optional(token),
      machineAlias: Schema.optional(token),
    }),
  ),
  environment: Schema.optional(
    Schema.Struct({
      codeshipSha: Schema.optional(token),
      agentConfigSha: Schema.optional(token),
      providerCliVersions: Schema.optional(Schema.Record(token, token)),
    }),
  ),
  evidence: Schema.optional(
    Schema.Struct({
      threadId: Schema.optional(token),
      turnItemId: Schema.optional(token),
      runId: Schema.optional(token),
      localRef: Schema.optional(token),
    }),
  ),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Report), {
  onExcessProperty: "error",
});

function isNoActiveTransactionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "errcode" in error &&
    error.errcode === 1 &&
    /no transaction is active/i.test(error.message)
  );
}

// Node 23.11 lacks DatabaseSync.isTransaction, so undefined still attempts rollback.
const mayBeInTransaction = (db: NodeSqlite.DatabaseSync): boolean =>
  (db as { readonly isTransaction?: boolean }).isTransaction !== false;

export function dailyFailureVolume(path: string) {
  return withFailureLedgerDb(path, { readOnly: true }, (db) =>
    db
      .prepare(`SELECT day,sum(events) AS events,count(*) AS signatures,sum(overflow) AS overflow
    FROM failure_daily WHERE day>=date('now','-6 days') GROUP BY day ORDER BY day`)
      .all(),
  );
}

export async function reportFailure(path: string, input: AsyncIterable<Uint8Array>) {
  const digest = NodeCrypto.createHash("sha256");
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    bytes += chunk.byteLength;
    digest.update(chunk);
    if (bytes <= 32768) chunks.push(Buffer.from(chunk));
  }
  const result = bytes <= 32768 ? decode(Buffer.concat(chunks).toString("utf8")) : undefined;
  if (result?._tag === "Some") {
    withFailureLedgerDb(path, { readOnly: false }, (db) => {
      writeReport(db, result.value);
    });
    return;
  }

  const key = digest.digest("hex");
  withFailureLedgerDb(path, { readOnly: false }, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`INSERT INTO failure_invalid VALUES(?,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ON CONFLICT(digest) DO UPDATE SET attempts=min(3,attempts+1), last_seen=excluded.last_seen`).run(
        key,
      );
      db.prepare(`INSERT INTO failure_deadletter SELECT digest,?,last_seen FROM failure_invalid
        WHERE digest=? AND (attempts>=3 OR ?=1) ON CONFLICT DO NOTHING`).run(
        bytes > 32768 ? "oversize" : "invalid_report",
        key,
        Number(bytes > 32768),
      );
      db.exec("COMMIT");
    } catch (error) {
      if (mayBeInTransaction(db)) {
        try {
          db.exec("ROLLBACK");
        } catch (rollbackError) {
          if (mayBeInTransaction(db) && !isNoActiveTransactionError(rollbackError)) {
            throw new Error("Could not roll back failure report transaction.", {
              cause: rollbackError,
            });
          }
        }
      }
      throw error;
    }
  });
  throw new Error(bytes > 32768 ? "Failure report exceeds 32 KiB." : "Invalid failure report.");
}

export function writeReport(db: NodeSqlite.DatabaseSync, row: typeof Report.Type) {
  db.prepare(`INSERT INTO failure_events(attempt_id,retry_of,producer,stage,class,code,
    occurred_at,observed_at,facets,environment,evidence) VALUES(?,?,?,?,?,?,?,coalesce(?,strftime('%Y-%m-%dT%H:%M:%fZ','now')),?,?,?)
    ON CONFLICT(attempt_id) DO NOTHING`).run(
    row.attemptId,
    row.retryOf ?? null,
    row.producer,
    row.stage,
    row.class,
    row.code ?? null,
    row.occurredAt,
    row.observedAt ?? null,
    JSON.stringify(row.facets ?? {}),
    JSON.stringify(row.environment ?? {}),
    JSON.stringify(row.evidence ?? {}),
  );
}
