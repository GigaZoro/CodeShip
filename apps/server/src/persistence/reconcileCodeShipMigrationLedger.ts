import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Fork migrations that released builds recorded in the upstream ledger, at ids 78 and up. */
export const legacyCodeShipMigrationNames = [
  "PeerScheduledTaskSnapshots",
  "CompletedRunAccountIndex",
  "UsageLimitHoldEndIndex",
  "ScheduledTaskRunHistory",
  "SharedSettingVersions",
  "ManualStepReviews",
  "SharedSettingVersionDriver",
  "UsageLimitHoldLifts",
  "ScheduledTaskRunConditions",
  "UsageLimitAnsweredAttempts",
  "ScheduledTaskLastRunOccurrence",
  "ScheduledTaskRunFailoverReason",
  "ThreadToolOutputRetention",
  "CompactOrchestrationIds",
  "CommandRuns",
  "ManualStepReviewLanguages",
  "PullRequestReviewGuideLanguages",
  "CommandRunLossEvidence",
  "MonitoringThreadAnalyses",
  "NodePayloadWithoutColumnKeys",
  "CommandRunProcessIdentity",
  "ScheduledTaskDescriptions",
  "TurnItemPayloadWithoutColumnKeys",
  "CommandRunShell",
  "MonitoringSettledThreadIndex",
  "MonitoringAnalysesWithoutProject",
  "MonitoringAnalysesSettleStamp",
  "MonitoringStoredDetailsAndRetries",
  "ColdThreadHistoryCompaction",
  "DatabaseSizeSamples",
  "ScheduledTaskRunReportedResult",
  "ThreadPreferences",
  "ScheduledTaskLastRunId",
  "UsageStopDecisions",
  "TurnItemMessageIndex",
  "IncrementalEventStoreCompaction",
  "UsageStopReplay",
  "UsageStopSteerTargets",
  "CommandRunLaterPidHolder",
  "UsageLimitRefusals",
  "CommandLaunchError",
  "CommandResultReported",
  "CommandWindowsIdentity",
  "CommandExitStatusError",
  "CommandStopLeftovers",
  "TextGenerationUsage",
  "ProviderThreadPinnedSystemInstructions",
  "DetachedSessionHosts",
  "ApiCreditBalances",
  "LaunchedThreadIndex",
  "SubagentsDropLaunchedFrom",
  "OpeningUserMessageIndex",
  "ActiveLaunchedThreadIndex",
  "AutoQuotaObservations",
  "WorkflowParticipantIndex",
  "AutoQuotaShadow",
  "AutoQuotaRequestTime",
  "CommandRunReceipts",
  "ApiCreditGrantStop",
  "LiveWorktreeIndex",
  "ServerUpdateReceipts",
] as const;

// Main released ids 131-134 after the upstream sync had taken fork ids 54 and 55 for its own
// migrations, ids 135-137 after it had also taken fork id 60, and ids 138 and up after it had also
// taken fork id 64, so each released group moves past them.
const FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATIONS = 131;
const FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATION_60 = 135;
const FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATION_64 = 138;

/** The fork ledger id that a released fork migration recorded upstream at `legacyId` moves to. */
const codeShipMigrationIdForLegacyId = (legacyId: number) =>
  legacyId -
  (legacyId < FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATIONS
    ? 77
    : legacyId < FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATION_60
      ? 75
      : legacyId < FIRST_LEGACY_ID_AFTER_SYNC_FORK_MIGRATION_64
        ? 74
        : 73);

/** Resumable fork migrations whose cursor released builds kept in `migration_progress`. */
const legacyResumableCodeShipMigrationIds = [91, 97, 100] as const;

type MigrationRow = { readonly id: number; readonly name: string };

/** Only exact released fork pairs move; an upstream migration at the same id stays upstream. */
export function reconciledCodeShipMigrationHistory<Row extends MigrationRow>(
  upstream: ReadonlyArray<Row>,
  fork: ReadonlyArray<Row>,
) {
  const moved = upstream.filter(({ id, name }) => legacyCodeShipMigrationNames[id - 78] === name);
  const movedIds = new Set(moved.map(({ id }) => id));
  const byId = new Map(fork.map((row) => [row.id, row]));
  const conflicts: string[] = [];
  for (const row of moved) {
    const id = codeShipMigrationIdForLegacyId(row.id);
    const existing = byId.get(id);
    if (existing !== undefined && existing.name !== row.name) {
      conflicts.push(`${id}_${row.name} (recorded: ${existing.name})`);
    } else {
      byId.set(id, { ...row, id });
    }
  }
  return {
    upstream: upstream.filter(({ id }) => !movedIds.has(id)),
    fork: [...byId.values()].sort((a, b) => a.id - b.id),
    moved,
    conflicts,
  };
}

export const reconcileCodeShipMigrationLedger = Effect.fn("reconcileCodeShipMigrationLedger")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables = new Set(
          (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('effect_sql_migrations', 'codeship_migrations', 'migration_progress', 'codeship_migration_progress')
    `).map(({ name }) => name),
        );
        if (!tables.has("effect_sql_migrations")) return [];
        type Row = MigrationRow & { readonly created_at: string };
        const upstream =
          yield* sql<Row>`SELECT migration_id AS id, name, created_at FROM effect_sql_migrations`;
        const fork = tables.has("codeship_migrations")
          ? yield* sql<Row>`SELECT migration_id AS id, name, created_at FROM codeship_migrations`
          : [];
        const reconciled = reconciledCodeShipMigrationHistory(upstream, fork);
        if (reconciled.conflicts.length > 0)
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: `Conflicting CodeShip migration history: ${reconciled.conflicts.join(", ")}`,
          });
        if (reconciled.moved.length > 0) {
          yield* sql`CREATE TABLE IF NOT EXISTS codeship_migrations (
        migration_id INTEGER PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      )`;
          for (const row of reconciled.moved) {
            yield* sql`INSERT INTO codeship_migrations (migration_id, name, created_at)
          VALUES (${codeShipMigrationIdForLegacyId(row.id)}, ${row.name}, ${row.created_at})
          ON CONFLICT (migration_id) DO UPDATE SET created_at = excluded.created_at`;
            yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${row.id} AND name = ${row.name}`;
          }
        }
        // A cursor is the fork's only while the upstream ledger still holds the fork migration
        // before it and nothing at its own id: a later upstream migration may take that id.
        if (tables.has("migration_progress")) {
          for (const legacyId of legacyResumableCodeShipMigrationIds) {
            const previous = legacyCodeShipMigrationNames[legacyId - 79];
            if (
              upstream.some(({ id }) => id === legacyId) ||
              !upstream.some(({ id, name }) => id === legacyId - 1 && name === previous)
            )
              continue;
            const cursors = yield* sql<{ readonly cursor_json: string }>`
          SELECT cursor_json FROM migration_progress WHERE migration_id = ${legacyId}
        `;
            const cursor = cursors[0];
            if (cursor === undefined) continue;
            const forkId = codeShipMigrationIdForLegacyId(legacyId);
            yield* sql`CREATE TABLE IF NOT EXISTS codeship_migration_progress (
          migration_id INTEGER PRIMARY KEY NOT NULL, cursor_json TEXT NOT NULL
        )`;
            const existing = yield* sql<{ readonly cursor_json: string }>`
          SELECT cursor_json FROM codeship_migration_progress WHERE migration_id = ${forkId}
        `;
            if (existing[0] !== undefined && existing[0].cursor_json !== cursor.cursor_json) {
              return yield* new Migrator.MigrationError({
                kind: "BadState",
                message: `Conflicting CodeShip migration cursors for ${forkId}_${legacyCodeShipMigrationNames[legacyId - 78]}.`,
              });
            }
            yield* sql`INSERT INTO codeship_migration_progress (migration_id, cursor_json)
          VALUES (${forkId}, ${cursor.cursor_json}) ON CONFLICT (migration_id) DO NOTHING`;
            yield* sql`DELETE FROM migration_progress WHERE migration_id = ${legacyId}`;
          }
          if ((yield* sql`SELECT 1 FROM migration_progress LIMIT 1`).length === 0) {
            yield* sql`DROP TABLE migration_progress`;
          }
        }
        return reconciled.moved;
      }),
    );
  },
);
