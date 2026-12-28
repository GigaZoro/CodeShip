// SQL shared by the live projection triggers and the resumable historical reader.
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const turnTable = "orchestration_v2_projection_turn_items";
const subagentTable = "orchestration_v2_projection_subagents";
const failedTurnExpr = (p: "" | "i.") => `${p}type='error' OR ${p}status = 'failed'
  OR (${p}type = 'dynamic_tool' AND ${p}status = 'completed' AND
    CASE WHEN json_valid(${p}payload_json) THEN json_type(${p}payload_json,'$.output.isError') END = 'true')`;
const failedTurnSql = failedTurnExpr("i.");
// IS TRUE keeps the audit's index to queries that repeat this text. As a bare OR, SQLite may read it
// for any query on failed or error items, in place of the index made for that query. Keep triggers on
// failedTurnSql so upgrading existing databases preserves failure_turn_* trigger parity.
export const failedTurnAuditExpr = (p: "" | "i.") => `(${failedTurnExpr(p)}) IS TRUE`;
export const failedTurnAuditSql = failedTurnAuditExpr("i.");

// Audit ownership independently of commandTaskIdSql so a malformed card can't hide a missing receipt.
// IS TRUE puts unknown ownership in the non-card partition, including invalid JSON.
export const auditCardFlag = (
  p: "" | "i.",
) => `(CASE WHEN ${p}type='subagent' AND json_valid(${p}payload_json) THEN
      json_extract(${p}payload_json,'$.origin')='app_owned'
      AND json_type(${p}payload_json,'$.command')='object'
      AND json_extract(${p}payload_json,'$.childThreadId') IS NULL
      AND json_extract(${p}payload_json,'$.remoteChild') IS NULL END IS TRUE)`;

// A denial belongs to the tool item alone. Other failures in the same run keep their own receipts.
export const toolNonExecutionKindSql = `CASE WHEN i.status='failed'
  AND i.type IN ('command_execution','dynamic_tool','file_change','file_search','web_search')
  AND json_valid(i.payload_json) THEN
    CASE WHEN json_type(i.payload_json,'$.toolNonExecutionKind')='text'
      THEN nullif(substr(json_extract(i.payload_json,'$.toolNonExecutionKind'),1,128),'') END
  END`;

// Providers update the same native error item as its retry number advances and when it recovers.
const retryExpr = (p: "" | "i.") => `CASE WHEN ${p}type='error' AND json_valid(${p}payload_json)
    THEN json_extract(${p}payload_json,'$.retry.attempt') END`;
const retry = retryExpr("i.");
export const turnAttemptExpr = (p: "" | "i.") =>
  `CASE WHEN (${retryExpr(p)}) >= 1 THEN 'turn-retry:'||json_array(${p}turn_item_id,${retryExpr(p)})
        ELSE 'turn:'||${p}turn_item_id END`;
export const turnAttemptSql = turnAttemptExpr("i.");
export const scheduleAttemptSql = (row: "NEW" | "s") =>
  `'schedule:'||${row}.run_id||':'||${row}.started_at`;

// A subagent row is a delegate unless it is a command card, whose runner row owns the failure.
export const delegateSubagentSql = (row = "") => {
  const prefix = row ? `${row}.` : "";
  return `CASE WHEN ${prefix}origin='app_owned'
    AND ${prefix}child_thread_id IS NULL AND json_valid(${prefix}payload_json)
    THEN json_type(${prefix}payload_json,'$.command')='object' AND json_extract(${prefix}payload_json,'$.remoteChild') IS NULL
  END IS NOT TRUE`;
};
// subagent_id is the projection's primary key. Each failure settles the row anew, so a restart's failure stays
// distinct, while started_at can be NULL for a queued workflow member and can still change after the failure.
// A failed row gets its key, and its receipt, once it has a failure time.
export const subagentAttemptSql = (row: string) =>
  `'subagent:'||json_array(${row}.subagent_id,${row}.completed_at)`;
// Explicit TEXT cast aligns expression-index affinity with TEXT subagent_id.
export const delegateSubagentIdExpr = (row = "") => {
  const prefix = row ? `${row}.` : "";
  return `CAST(CASE WHEN json_valid(${prefix}payload_json) THEN json_extract(${prefix}payload_json,'$.subagentId') END AS TEXT)`;
};
// Matches the turn item i that stands for a delegate row.
export const delegateTurnSql = (row: string) => `i.thread_id=${row}.thread_id AND i.type='subagent'
  AND ${delegateSubagentIdExpr("i")}=${row}.subagent_id`;
// For turn item i: the receipt its failed delegate row recorded before the item failed, else NULL.
export const subagentReceiptSql = `(SELECT e.attempt_id FROM ${subagentTable} s
    JOIN failure_events e ON e.attempt_id=${subagentAttemptSql("s")}
    WHERE i.status='failed' AND s.status='failed' AND ${delegateTurnSql("s")} AND ${delegateSubagentSql("s")})`;
const liveEnvironment = `json_object('codeshipSha',ctx.codeship_sha,'agentConfigSha',ctx.agent_config_sha,
    'providerCliVersions',(SELECT json_group_object(instance_id,version) FROM failure_provider_versions))`;

// Command cards and genuine delegates share a type and the same allocator. The card
// survives a deleted runner row, including a queued command that never launched.
export const commandTaskIdSql = `CASE WHEN i.type='subagent' AND json_valid(i.payload_json) THEN
  CASE WHEN json_extract(i.payload_json,'$.origin')='app_owned'
    AND json_type(i.payload_json,'$.command.command')='text'
    AND json_extract(i.payload_json,'$.childThreadId') IS NULL
    AND json_extract(i.payload_json,'$.remoteChild') IS NULL
    AND json_type(i.payload_json,'$.subagentId')='text'
  THEN nullif(json_extract(i.payload_json,'$.subagentId'),'') END END`;

export const commandAuditFailureSql = (declared = "expected_assertion IS NOT NULL") =>
  `(status IN ('lost','timed_out','unstarted') OR (status='exited' AND (exit_code IS NOT 0 OR (${declared}))))`;

export function commandFailureSql(row: "NEW" | "c") {
  const operation = `${row}.required_operation`;
  const status = `${row}.status`;
  const landingOutcome = `((${status} IS 'exited' AND ${row}.exit_code IS NOT NULL)
    OR (${status} IS 'lost' AND ${row}.lost_reason IS 'no-pid'))`;
  const cli = `(${operation} IS 'landing' AND ${landingOutcome})`;
  return {
    stage: `coalesce(${operation},'command_run')`,
    kind: `CASE WHEN ${operation} IS NULL THEN 'command_failed' ELSE 'required_operation_failed' END`,
    code: `CASE WHEN ${status}='exited' AND ${row}.exit_code IS NULL THEN 'exit_status_missing'
      WHEN ${status} IN ('exited','lost','timed_out','unstarted') THEN ${status} ELSE 'unrecorded' END`,
    landingOutcome,
    cli,
    runner: `(${status} IN ('timed_out','unstarted','lost') OR
      (${status}='exited' AND ${row}.exit_code IS NOT 0)) AND NOT ${cli}`,
  };
}

const projected = commandFailureSql("c");
const terminal = commandFailureSql("NEW");
export const commandCaptureTrigger = `CREATE TRIGGER failure_required_command AFTER UPDATE OF status,exit_code ON command_runs
    WHEN ${terminal.runner}
    BEGIN
      INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
      VALUES('command:'||NEW.task_id,'codeship',${terminal.stage},${terminal.kind},
        ${terminal.code},coalesce(NEW.ended_at,${now}),json_object('threadId',NEW.thread_id,'taskId',NEW.task_id))
      ON CONFLICT(attempt_id) DO NOTHING;
    END`;

export function captureTurnItems(
  source: string,
  range: string,
  mode: "live" | "backfill" | "legacy" = "backfill",
) {
  const live = mode === "live";
  const environment = live ? liveEnvironment : "'{}'";
  // The projection transaction classifies messages in freezeTurnIdentities. The trigger never copies diagnostic text.
  return `INSERT INTO failure_events(attempt_id,retry_of,producer,stage,class,code,occurred_at,evidence,facets,environment)
    WITH failed AS (
      SELECT i.*, ${mode === "legacy" ? "NULL" : commandTaskIdSql} AS command_id,
        ${toolNonExecutionKindSql} AS non_execution_kind FROM ${source} i
      WHERE (${range}) AND (${failedTurnSql})
    )
    SELECT ${turnAttemptSql},
      CASE WHEN (${retry}) > 1 THEN 'turn-retry:'||json_array(i.turn_item_id,(${retry})-1) END,
      'codeship', i.type,
      CASE WHEN i.non_execution_kind IS NOT NULL THEN 'tool_not_executed'
        WHEN i.type = 'dynamic_tool' AND json_valid(i.payload_json)
        AND json_type(i.payload_json,'$.output.isError') = 'true' THEN 'contract_violation'
        WHEN json_valid(i.payload_json) THEN coalesce(substr(json_extract(i.payload_json,'$.failure.class'),1,128),'turn_failed')
        ELSE 'turn_failed' END,
      CASE WHEN i.non_execution_kind IS NOT NULL THEN i.non_execution_kind
        WHEN i.type = 'dynamic_tool' AND json_valid(i.payload_json)
        AND json_type(i.payload_json,'$.output.isError') = 'true' THEN 'mcp_is_error'
        WHEN json_valid(i.payload_json) THEN substr(json_extract(i.payload_json,'$.failure.code'),1,128) END,
      i.updated_at, json_object('threadId',i.thread_id,'turnItemId',i.turn_item_id,'runId',i.run_id),
      json_object('provider',r.provider,'model',CASE WHEN json_valid(r.payload_json) THEN substr(json_extract(r.payload_json,'$.modelSelection.model'),1,256) END,
        'option', CASE WHEN json_valid(r.payload_json) THEN substr(json_extract(r.payload_json,'$.modelSelection.options'),1,1024) END,
        'catalogVerdict', CASE WHEN json_valid(i.payload_json) THEN
          CASE json_type(i.payload_json,'$.failure.catalogAdvertised')
            WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' END END,
        'accountAlias',r.provider_instance_id,'machineAlias',${live ? "ctx.machine_alias" : "NULL"}), ${environment}
    FROM failed i LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=i.run_id
    ${live ? "CROSS JOIN failure_runtime ctx" : ""}
    WHERE i.command_id IS NULL AND ${subagentReceiptSql} IS NULL
    UNION ALL
    SELECT 'command:'||i.command_id,NULL,'codeship',${projected.stage},${projected.kind},${projected.code},
      coalesce(c.ended_at,i.updated_at),json_object('threadId',i.thread_id,'taskId',i.command_id),'{}','{}'
    FROM failed i LEFT JOIN command_runs c ON c.task_id=i.command_id AND c.thread_id=i.thread_id
    WHERE i.command_id IS NOT NULL AND NOT ${projected.cli}
    ON CONFLICT(attempt_id) DO NOTHING`;
}

export const turnCaptureTriggers = ["INSERT", "UPDATE OF status,payload_json"].map(
  (operation, index) =>
    `CREATE TRIGGER failure_turn_${index} AFTER ${operation} ON ${turnTable}
      WHEN NEW.type='error' OR NEW.status='failed' OR (NEW.type='dynamic_tool' AND NEW.status='completed')
      BEGIN ${captureTurnItems(turnTable, "i.rowid=NEW.rowid", "live")}; END`,
);

// Some delegates never have a turn item: a Claude workflow's members exist only as subagent rows.
// A delegate with a turn item keeps the turn's receipt, which carries the failure's class and code.
// Its row usually fails before the item does, so an unfinished item stands for the failure, and so
// does a finished one that recorded its receipt. A failed item without one gave way to the row's.
const endedWithoutFailing = "('completed','cancelled','interrupted')";
export function captureSubagents(source: string, row: string, range: string, live: boolean) {
  return `INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence,facets,environment)
    SELECT ${subagentAttemptSql(row)},'codeship','subagent','turn_failed','subagent_failed',
      ${row}.completed_at,
      json_object('threadId',${row}.thread_id,'subagentId',${row}.subagent_id,'runId',${row}.run_id),
      json_object('provider',${row}.provider,'accountAlias',${row}.provider_instance_id,
        'machineAlias',${live ? "ctx.machine_alias" : "NULL"}),${live ? liveEnvironment : "'{}'"}
    FROM ${source}
    WHERE (${range}) AND ${row}.status='failed' AND ${row}.completed_at IS NOT NULL AND ${delegateSubagentSql(row)}
      AND NOT EXISTS(SELECT 1 FROM ${turnTable} i WHERE ${delegateTurnSql(row)} AND ((i.status<>'failed' AND i.status NOT IN ${endedWithoutFailing})
        OR EXISTS(SELECT 1 FROM failure_events e WHERE e.attempt_id='turn:'||i.turn_item_id)))
    ${live ? "" : `ORDER BY ${row}.completed_at,${row}.subagent_id`}
    ON CONFLICT(attempt_id) DO NOTHING`;
}

export const subagentCaptureTriggers = [
  ...["INSERT", "UPDATE OF status,completed_at"].map(
    (operation, index) =>
      `CREATE TRIGGER failure_subagent_${index} AFTER ${operation} ON ${subagentTable}
      WHEN NEW.status='failed'${index ? " AND (OLD.status IS NOT 'failed' OR OLD.completed_at IS NULL)" : ""}
      BEGIN ${captureSubagents("failure_runtime ctx", "NEW", "1", true)}; END`,
  ),
  ...["INSERT", "UPDATE OF status"].map(
    (operation, index) =>
      `CREATE TRIGGER failure_subagent_item_${index} AFTER ${operation} ON ${turnTable}
      WHEN NEW.type='subagent' AND NEW.status IN ${endedWithoutFailing}
      BEGIN ${captureSubagents(
        `failure_runtime ctx JOIN ${subagentTable} s ON s.subagent_id=CASE WHEN json_valid(NEW.payload_json)
          THEN json_extract(NEW.payload_json,'$.subagentId') END AND s.thread_id=NEW.thread_id`,
        "s",
        "1",
        true,
      )}; END`,
  ),
];

// The cap limits detail only. Each attempt still advances the receipt cursor.
// Pre-upgrade overflow markers have already contributed to their daily totals.
export const admissionTriggers = [
  `CREATE TRIGGER failure_event_admission BEFORE INSERT ON failure_events BEGIN
    INSERT INTO failure_deadletter SELECT lower(hex(randomblob(16))),'oversize',${now}
      WHERE length(cast(NEW.attempt_id || coalesce(NEW.retry_of,'') || NEW.producer || NEW.stage ||
        NEW.class || coalesce(NEW.code,'') || NEW.masked_template || NEW.facets || NEW.environment || NEW.evidence AS BLOB))>32768;
    SELECT RAISE(IGNORE) WHERE changes()>0;
    SELECT RAISE(IGNORE) WHERE EXISTS(SELECT 1 FROM failure_events WHERE attempt_id=NEW.attempt_id);
    INSERT INTO failure_daily(day,signature,events) SELECT substr(NEW.occurred_at,1,10),
      json_array(NEW.producer,NEW.stage,NEW.class,NEW.code),1
      WHERE NOT EXISTS(SELECT 1 FROM failure_overflow WHERE attempt_id=NEW.attempt_id)
      ON CONFLICT(day,signature) DO UPDATE SET events=events+1, overflow=overflow+(events>=1000);
    INSERT INTO failure_overflow(attempt_id) SELECT NEW.attempt_id WHERE changes()>0 AND EXISTS(
      SELECT 1 FROM failure_daily WHERE day=substr(NEW.occurred_at,1,10)
      AND signature=json_array(NEW.producer,NEW.stage,NEW.class,NEW.code) AND overflow>0);
  END`,
  `CREATE TRIGGER failure_event_compact AFTER INSERT ON failure_events
    WHEN EXISTS(SELECT 1 FROM failure_overflow WHERE attempt_id=NEW.attempt_id) BEGIN
    UPDATE failure_events SET facets=json_remove(facets,'$.model','$.option','$.machineAlias'),
      environment=json_remove(environment,'$.providerCliVersions'),
      evidence=json_remove(evidence,'$.localRef')
    WHERE seq=NEW.seq;
  END`,
];

export const failureSchema = [
  `CREATE TABLE failure_runtime(id INTEGER PRIMARY KEY CHECK(id=1),machine_alias TEXT NOT NULL,codeship_sha TEXT,agent_config_sha TEXT)`,
  "INSERT INTO failure_runtime(id,machine_alias) VALUES(1,lower(hex(randomblob(8))))",
  "CREATE TABLE failure_provider_versions(instance_id TEXT PRIMARY KEY, version TEXT NOT NULL)",
  `CREATE TABLE failure_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL UNIQUE,
    retry_of TEXT, producer TEXT NOT NULL, stage TEXT NOT NULL, class TEXT NOT NULL, code TEXT,
    masked_template TEXT NOT NULL DEFAULT '[masked]', facets TEXT NOT NULL DEFAULT '{}',
    environment TEXT NOT NULL DEFAULT '{}', evidence TEXT NOT NULL DEFAULT '{}',
    occurred_at TEXT NOT NULL, observed_at TEXT NOT NULL DEFAULT (${now}),
    ingested_at TEXT NOT NULL DEFAULT (${now}),
    CHECK(length(cast(attempt_id || coalesce(retry_of,'') || producer || stage || class ||
      coalesce(code,'') || masked_template || facets || environment || evidence AS BLOB)) <= 32768))`,
  "CREATE INDEX failure_events_retention ON failure_events(ingested_at)",
  `CREATE TABLE failure_daily(day TEXT NOT NULL, signature TEXT NOT NULL, events INTEGER NOT NULL,
    overflow INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day,signature)) WITHOUT ROWID`,
  `CREATE TABLE failure_overflow(attempt_id TEXT PRIMARY KEY, ingested_at TEXT NOT NULL DEFAULT (${now}))`,
  "CREATE INDEX failure_overflow_retention ON failure_overflow(ingested_at)",
  `CREATE TABLE failure_invalid(digest TEXT PRIMARY KEY, attempts INTEGER NOT NULL, last_seen TEXT NOT NULL)`,
  `CREATE TABLE failure_deadletter(digest TEXT PRIMARY KEY, reason TEXT NOT NULL, quarantined_at TEXT NOT NULL)`,
  ...admissionTriggers,
  commandCaptureTrigger,
  `CREATE TRIGGER failure_schedule_terminal AFTER UPDATE OF outcome ON scheduled_task_runs
    WHEN NEW.outcome='failed' AND OLD.outcome<>'failed' BEGIN
      INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
      VALUES(${scheduleAttemptSql("NEW")},'codeship','scheduled_final','required_operation_failed',
        'scheduled_run_failed',coalesce(NEW.completed_at,${now}),json_object('runId',NEW.run_id,'threadId',NEW.thread_id))
      ON CONFLICT(attempt_id) DO NOTHING;
    END`,
  ...turnCaptureTriggers,
  ...subagentCaptureTriggers,
];

/** Receipt pages carry this so a consumer can prove loss instead of guessing from sparse sequence numbers. */
export const ledgerStateSchema = [
  `CREATE TABLE failure_ledger_state(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,
    pruned_through INTEGER NOT NULL)`,
  // Deletions before this table existed are unknown, so everything below the oldest retained row counts.
  `INSERT INTO failure_ledger_state VALUES(1,lower(hex(randomblob(32))),coalesce(
    (SELECT min(seq)-1 FROM failure_events),
    (SELECT seq FROM sqlite_sequence WHERE name='failure_events'),0))`,
  `CREATE TRIGGER failure_event_pruned AFTER DELETE ON failure_events BEGIN
    UPDATE failure_ledger_state SET pruned_through=max(pruned_through,OLD.seq) WHERE id=1;
  END`,
];

const expiringRows = [
  ["failure_events", "ingested_at"],
  ["failure_overflow", "ingested_at"],
  ["failure_invalid", "last_seen"],
  ["failure_deadletter", "quarantined_at"],
].map(
  ([table, column]) =>
    `DELETE FROM ${table} WHERE ${column}<strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`,
);

export const failureRetention = [
  ...expiringRows,
  "DELETE FROM failure_daily WHERE day<date('now','-30 days')",
];
