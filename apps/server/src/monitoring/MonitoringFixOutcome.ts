import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MonitoringError,
  MonitoringFindingCode,
  MonitoringFixChatScope,
  type MonitoringFixOutcomeBucket,
  type MonitoringFixOutcomeInput,
  type MonitoringFixOutcomeIntegrity,
  type MonitoringFixOutcomeResult,
  type MonitoringFixOutcomeWindow,
  type MonitoringThreadKind,
} from "@t3tools/contracts/monitoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ANALYZER_VERSION } from "./ThreadAnalyzer.ts";

const DAY_MS = 86_400_000;
export const BASELINE_DAYS = 28;
export const MIN_BASELINE_HISTORY_DAYS = 14;
export const MAX_OUTCOME_DAYS = 120;
const FALLBACK_CLICKED_WINDOW_DAYS = 7;
const BUCKET_DAYS = 7;

const isFindingCode = Schema.is(MonitoringFindingCode);
const ScopeJson = Schema.fromJsonString(MonitoringFixChatScope);
const decodeScope = Schema.decodeUnknownEffect(ScopeJson);

interface StoredFixChatMeta {
  readonly thread_id: string;
  readonly code: string;
  readonly started_at: string;
  readonly scope_json: string | null;
  readonly analyzer_version: number | null;
}

interface AnalyzedWindowRow {
  readonly thread_id: string;
  readonly created_at: string;
  readonly hit: number;
  readonly reopens: number;
}

interface ScopeFilter {
  readonly projectId?: ProjectId | undefined;
  readonly kind?: MonitoringThreadKind | undefined;
  readonly model?: string | undefined;
}

const ZERO_INTEGRITY: MonitoringFixOutcomeIntegrity = {
  unanalyzed: 0,
  reopened: 0,
  deleted: 0,
};

function formatIsoMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function listedNonFixThread(sql: SqlClient.SqlClient) {
  return sql`
    json_valid(t.payload_json)
    AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
    AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
    AND t.thread_id NOT LIKE 'monitoring-fix:%'
    AND t.thread_id NOT IN (SELECT thread_id FROM monitoring_fix_chats)
    AND COALESCE(json_extract(t.payload_json, '$.lineage.rootThreadId'), t.thread_id)
      NOT LIKE 'monitoring-fix:%'
    AND COALESCE(json_extract(t.payload_json, '$.lineage.rootThreadId'), t.thread_id)
      NOT IN (SELECT thread_id FROM monitoring_fix_chats)
  `;
}

const measureWindow = Effect.fn("MonitoringFixOutcome.measureWindow")(function* (
  sql: SqlClient.SqlClient,
  params: {
    readonly code: MonitoringFindingCode;
    readonly since: string;
    readonly until: string;
    readonly strictStart: boolean;
    readonly filter: ScopeFilter;
  },
) {
  const timeBound = params.strictStart
    ? sql`t.created_at > ${params.since} AND t.created_at <= ${params.until}`
    : sql`t.created_at >= ${params.since} AND t.created_at < ${params.until}`;
  const projectBound =
    params.filter.projectId === undefined
      ? sql``
      : sql`AND t.project_id = ${params.filter.projectId}`;
  const kindBound =
    params.filter.kind === undefined
      ? sql``
      : sql`AND json_extract(m.summary_json, '$.kind') = ${params.filter.kind}`;
  const modelBound =
    params.filter.model === undefined
      ? sql``
      : sql`AND coalesce(json_extract(m.summary_json, '$.models[0]'), '') = ${params.filter.model}`;

  const analyzed = yield* sql<AnalyzedWindowRow>`
      SELECT
        t.thread_id,
        t.created_at,
        EXISTS (
          SELECT 1
          FROM json_each(m.summary_json, '$.findings') f
          WHERE json_extract(f.value, '$.code') = ${params.code}
        ) AS hit,
        COALESCE(json_extract(m.summary_json, '$.reopens'), 0) AS reopens
      FROM orchestration_v2_projection_threads t
      JOIN monitoring_thread_analyses m
        ON m.thread_id = t.thread_id
        AND m.analyzer_version = ${ANALYZER_VERSION}
        AND m.summary_json IS NOT NULL
        AND m.settled_at = json_extract(t.payload_json, '$.settledAt')
      WHERE ${timeBound}
        AND t.deleted_at IS NULL
        AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
        AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL
        AND ${listedNonFixThread(sql)}
        ${projectBound}
        ${kindBound}
        ${modelBound}
      ORDER BY t.created_at ASC, t.thread_id ASC
    `;

  const [integrityRow] = yield* sql<{
    readonly unanalyzed: number;
    readonly deleted: number;
    readonly unsettled_reopened: number;
  }>`
      SELECT
        COUNT(*) FILTER (
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
            AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL
            AND (
              m.thread_id IS NULL
              OR m.summary_json IS NULL
              OR m.analyzer_version != ${ANALYZER_VERSION}
              OR m.settled_at != json_extract(t.payload_json, '$.settledAt')
            )
        ) AS unanalyzed,
        COUNT(*) FILTER (WHERE t.deleted_at IS NOT NULL) AS deleted,
        COUNT(*) FILTER (
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(t.payload_json, '$.unsettledAt') IS NOT NULL
        ) AS unsettled_reopened
      FROM orchestration_v2_projection_threads t
      LEFT JOIN monitoring_thread_analyses m ON m.thread_id = t.thread_id
      WHERE ${timeBound}
        AND ${listedNonFixThread(sql)}
        ${projectBound}
    `;

  let chatsHit = 0;
  let analyzedReopened = 0;
  for (const row of analyzed) {
    if (row.hit === 1) chatsHit += 1;
    if (row.reopens > 0) analyzedReopened += 1;
  }

  const days = Math.max(0, (Date.parse(params.until) - Date.parse(params.since)) / DAY_MS);
  const window: MonitoringFixOutcomeWindow = {
    chats: analyzed.length,
    chatsHit,
    days,
    since: params.since,
    until: params.until,
  };
  const integrity: MonitoringFixOutcomeIntegrity = {
    unanalyzed: integrityRow?.unanalyzed ?? 0,
    reopened: analyzedReopened + (integrityRow?.unsettled_reopened ?? 0),
    deleted: integrityRow?.deleted ?? 0,
  };
  return { window, integrity, analyzed };
});

function buildAfterBuckets(
  sinceMs: number,
  untilMs: number,
  rows: ReadonlyArray<AnalyzedWindowRow>,
): ReadonlyArray<MonitoringFixOutcomeBucket> {
  if (untilMs <= sinceMs) return [];
  const bucketSpanMs = BUCKET_DAYS * DAY_MS;
  const bucketCount = Math.max(1, Math.ceil((untilMs - sinceMs) / bucketSpanMs));
  const buckets: Array<{ since: string; until: string; chats: number; chatsHit: number }> = [];
  for (let index = 0; index < bucketCount; index += 1) {
    const start = sinceMs + index * bucketSpanMs;
    const end = Math.min(untilMs, start + bucketSpanMs);
    buckets.push({
      since: formatIsoMs(start),
      until: formatIsoMs(end),
      chats: 0,
      chatsHit: 0,
    });
  }
  for (const row of rows) {
    const createdMs = Date.parse(row.created_at);
    if (!Number.isFinite(createdMs) || createdMs <= sinceMs) continue;
    const index = Math.min(
      buckets.length - 1,
      Math.max(0, Math.floor((createdMs - sinceMs) / bucketSpanMs)),
    );
    const bucket = buckets[index];
    if (bucket === undefined) continue;
    bucket.chats += 1;
    if (row.hit === 1) bucket.chatsHit += 1;
  }
  return buckets;
}

function sumIntegrity(
  a: MonitoringFixOutcomeIntegrity,
  b: MonitoringFixOutcomeIntegrity,
): MonitoringFixOutcomeIntegrity {
  return {
    unanalyzed: a.unanalyzed + b.unanalyzed,
    reopened: a.reopened + b.reopened,
    deleted: a.deleted + b.deleted,
  };
}

/**
 * Recomputes before (excluded 28-day baseline) and after (created after settle) counts for a fix
 * chat on every read. Never reads display snapshots and never stores verdicts.
 */
export const computeFixOutcome = Effect.fn("MonitoringFixOutcome.compute")(function* (
  sql: SqlClient.SqlClient,
  threads: ThreadManagement.ThreadManagementService["Service"],
  input: MonitoringFixOutcomeInput,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const clampSinceMs = nowMs - MAX_OUTCOME_DAYS * DAY_MS;

  if (!("threadId" in input)) {
    const baselineSinceMs = Math.max(clampSinceMs, Date.parse(input.baselineSince));
    const baselineUntilMs = Date.parse(input.baselineUntil);
    const afterSinceMs = Date.parse(input.afterSince);
    const afterUntilMs = Math.min(
      nowMs,
      afterSinceMs + MAX_OUTCOME_DAYS * DAY_MS,
      Date.parse(input.afterUntil),
    );
    if (
      !Number.isFinite(baselineSinceMs) ||
      !Number.isFinite(baselineUntilMs) ||
      !Number.isFinite(afterSinceMs) ||
      !Number.isFinite(afterUntilMs)
    ) {
      return yield* new MonitoringError({ message: "The fix outcome window is invalid." });
    }
    const filter: ScopeFilter = {
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      ...(input.model === undefined ? {} : { model: input.model }),
    };
    const [baselineRead, afterRead, earliestRow] = yield* Effect.gen(function* () {
      const b = yield* measureWindow(sql, {
        code: input.code,
        since: formatIsoMs(baselineSinceMs),
        until: formatIsoMs(baselineUntilMs),
        strictStart: false,
        filter,
      });
      const a = yield* measureWindow(sql, {
        code: input.code,
        since: formatIsoMs(afterSinceMs),
        until: formatIsoMs(afterUntilMs),
        strictStart: true,
        filter,
      });
      const [earliest] = yield* sql<{ readonly earliest: string | null }>`
        SELECT MIN(t.created_at) AS earliest
        FROM orchestration_v2_projection_threads t
        WHERE t.created_at < ${formatIsoMs(baselineUntilMs)}
          AND t.created_at >= ${formatIsoMs(baselineUntilMs - MAX_OUTCOME_DAYS * DAY_MS)}
          AND t.deleted_at IS NULL
          AND ${listedNonFixThread(sql)}
      `;
      return [b, a, earliest] as const;
    }).pipe(
      sql.withTransaction,
      NodeSqliteClient.readOnly,
      NodeSqliteClient.inBackground,
      Effect.mapError(
        (cause) => new MonitoringError({ message: "Could not compute fix outcome.", cause }),
      ),
    );

    const baselineSpanDays = Math.max(0, (baselineUntilMs - baselineSinceMs) / DAY_MS);
    const earliestMs = earliestRow?.earliest ? Date.parse(earliestRow.earliest) : Number.NaN;
    const baselineHistoryDays = Number.isFinite(earliestMs)
      ? Math.min(baselineSpanDays, Math.max(0, (baselineUntilMs - earliestMs) / DAY_MS))
      : 0;
    const baselineTooEarly =
      baselineSpanDays < MIN_BASELINE_HISTORY_DAYS ||
      baselineHistoryDays < MIN_BASELINE_HISTORY_DAYS;
    const integrity = sumIntegrity(baselineRead.integrity, afterRead.integrity);
    const status =
      integrity.unanalyzed > 0 ? "held_unanalyzed" : baselineTooEarly ? "too_early" : "ready";

    return {
      status,
      code: input.code,
      fixMoment: formatIsoMs(afterSinceMs),
      multiEnvironment: true,
      baseline: baselineRead.window,
      baselineTooEarly,
      baselineHistoryDays,
      after: afterRead.window,
      afterBuckets: buildAfterBuckets(afterSinceMs, afterUntilMs, afterRead.analyzed),
      integrity,
      analyzerVersionChanged: false,
      scopeFilters: filter,
    } satisfies MonitoringFixOutcomeResult;
  }

  const [record] = yield* sql<StoredFixChatMeta>`
    SELECT thread_id, code, started_at, scope_json, analyzer_version
    FROM monitoring_fix_chats
    WHERE thread_id = ${input.threadId}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) => new MonitoringError({ message: "Could not read fix chat record.", cause }),
    ),
  );

  if (record === undefined || !isFindingCode(record.code)) {
    return {
      status: "not_found",
      code: null,
      fixMoment: null,
      multiEnvironment: false,
      baseline: null,
      baselineTooEarly: false,
      baselineHistoryDays: 0,
      after: null,
      afterBuckets: [],
      integrity: ZERO_INTEGRITY,
      analyzerVersionChanged: false,
      scopeFilters: null,
    } satisfies MonitoringFixOutcomeResult;
  }

  const code = record.code;
  const analyzerVersionChanged =
    record.analyzer_version !== null && record.analyzer_version !== ANALYZER_VERSION;
  const scope =
    record.scope_json === null
      ? null
      : Option.getOrNull(yield* decodeScope(record.scope_json).pipe(Effect.option));

  const shell = yield* threads
    .getThreadShell(input.threadId)
    .pipe(
      Effect.mapError(
        (cause) => new MonitoringError({ message: "Could not read fix chat status.", cause }),
      ),
    );

  const settledAtUtc =
    shell !== null &&
    shell.deletedAt === null &&
    shell.settledOverride === "settled" &&
    shell.settledAt !== null
      ? shell.settledAt
      : null;

  const fixMomentMs =
    settledAtUtc === null
      ? null
      : DateTime.isDateTime(settledAtUtc)
        ? DateTime.toEpochMillis(settledAtUtc)
        : Date.parse(settledAtUtc);

  let filter: ScopeFilter = {};
  let multiEnvironment = false;
  if (scope !== null && "view" in scope) {
    filter = {
      ...(scope.view.projectId === undefined ? {} : { projectId: scope.view.projectId }),
      ...(scope.view.kind === undefined ? {} : { kind: scope.view.kind }),
      ...(scope.view.model === undefined ? {} : { model: scope.view.model }),
    };
    multiEnvironment = scope.view.projectId === undefined;
  } else if (shell !== null && shell.deletedAt === null) {
    filter = { projectId: shell.projectId };
  }

  const scopeFilters = {
    ...(filter.kind === undefined ? {} : { kind: filter.kind }),
    ...(filter.model === undefined ? {} : { model: filter.model }),
  };

  if (fixMomentMs === null || !Number.isFinite(fixMomentMs)) {
    return {
      status: "not_settled",
      code,
      fixMoment: null,
      multiEnvironment,
      baseline: null,
      baselineTooEarly: false,
      baselineHistoryDays: 0,
      after: null,
      afterBuckets: [],
      integrity: ZERO_INTEGRITY,
      analyzerVersionChanged,
      scopeFilters,
    } satisfies MonitoringFixOutcomeResult;
  }

  // Determine the clicked window's start so the 28-day baseline strictly precedes it and never
  // includes the peak window that triggered the click (avoiding regression to the mean).
  let baselineUntilMs: number;
  if (scope !== null && "view" in scope) {
    baselineUntilMs = Date.parse(scope.view.since);
  } else if (scope !== null && "threadIds" in scope && scope.threadIds.length > 0) {
    const [earliestInput] = yield* sql<{ readonly earliest: string | null }>`
      SELECT MIN(created_at) AS earliest
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in(scope.threadIds)}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) => new MonitoringError({ message: "Could not read fix chat scope.", cause }),
      ),
    );
    const earliestMs = earliestInput?.earliest ? Date.parse(earliestInput.earliest) : Number.NaN;
    baselineUntilMs = Number.isFinite(earliestMs)
      ? earliestMs
      : Date.parse(record.started_at) - FALLBACK_CLICKED_WINDOW_DAYS * DAY_MS;
  } else {
    baselineUntilMs = Date.parse(record.started_at) - FALLBACK_CLICKED_WINDOW_DAYS * DAY_MS;
  }

  let baselineSinceMs = Math.max(clampSinceMs, baselineUntilMs - BASELINE_DAYS * DAY_MS);

  // Cut the baseline off at any earlier non-dismissed fix of the same weak point.
  const previousFixes = yield* sql<{
    readonly thread_id: string;
    readonly started_at: string;
    readonly settled_at: string | null;
  }>`
    SELECT
      f.thread_id,
      f.started_at,
      CASE
        WHEN t.deleted_at IS NULL AND json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
        THEN json_extract(t.payload_json, '$.settledAt')
        ELSE NULL
      END AS settled_at
    FROM monitoring_fix_chats f
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = f.thread_id
    WHERE f.code = ${code}
      AND f.dismissed_at IS NULL
      AND f.thread_id != ${input.threadId}
      AND f.started_at < ${record.started_at}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(
      (cause) => new MonitoringError({ message: "Could not read prior fix chats.", cause }),
    ),
  );

  for (const previous of previousFixes) {
    const cutoffIso = previous.settled_at ?? previous.started_at;
    const cutoffMs = Date.parse(cutoffIso);
    if (Number.isFinite(cutoffMs) && cutoffMs < baselineUntilMs && cutoffMs > baselineSinceMs) {
      baselineSinceMs = cutoffMs;
    }
  }

  const afterSinceMs = fixMomentMs;
  const afterUntilMs = Math.min(nowMs, afterSinceMs + MAX_OUTCOME_DAYS * DAY_MS);
  const baselineSinceIso = formatIsoMs(baselineSinceMs);
  const baselineUntilIso = formatIsoMs(baselineUntilMs);
  const afterSinceIso = formatIsoMs(afterSinceMs);
  const afterUntilIso = formatIsoMs(afterUntilMs);

  const [baselineRead, afterRead, earliestRow] = yield* Effect.gen(function* () {
    const b =
      baselineUntilMs > baselineSinceMs
        ? yield* measureWindow(sql, {
            code,
            since: baselineSinceIso,
            until: baselineUntilIso,
            strictStart: false,
            filter,
          })
        : {
            window: {
              chats: 0,
              chatsHit: 0,
              days: 0,
              since: baselineSinceIso,
              until: baselineUntilIso,
            },
            integrity: ZERO_INTEGRITY,
            analyzed: [],
          };
    const a =
      afterUntilMs > afterSinceMs
        ? yield* measureWindow(sql, {
            code,
            since: afterSinceIso,
            until: afterUntilIso,
            strictStart: true,
            filter,
          })
        : {
            window: {
              chats: 0,
              chatsHit: 0,
              days: 0,
              since: afterSinceIso,
              until: afterUntilIso,
            },
            integrity: ZERO_INTEGRITY,
            analyzed: [],
          };
    const projectBound =
      filter.projectId === undefined ? sql`` : sql`AND t.project_id = ${filter.projectId}`;
    const [earliest] = yield* sql<{ readonly earliest: string | null }>`
      SELECT MIN(t.created_at) AS earliest
      FROM orchestration_v2_projection_threads t
      WHERE t.created_at < ${baselineUntilIso}
        AND t.created_at >= ${formatIsoMs(baselineUntilMs - MAX_OUTCOME_DAYS * DAY_MS)}
        AND t.deleted_at IS NULL
        AND ${listedNonFixThread(sql)}
        ${projectBound}
    `;
    return [b, a, earliest] as const;
  }).pipe(
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    NodeSqliteClient.inBackground,
    Effect.mapError(
      (cause) => new MonitoringError({ message: "Could not compute fix outcome.", cause }),
    ),
  );

  const baselineSpanDays = Math.max(0, (baselineUntilMs - baselineSinceMs) / DAY_MS);
  const earliestMs = earliestRow?.earliest ? Date.parse(earliestRow.earliest) : Number.NaN;
  const baselineHistoryDays = Number.isFinite(earliestMs)
    ? Math.min(baselineSpanDays, Math.max(0, (baselineUntilMs - earliestMs) / DAY_MS))
    : 0;
  const baselineTooEarly =
    baselineSpanDays < MIN_BASELINE_HISTORY_DAYS || baselineHistoryDays < MIN_BASELINE_HISTORY_DAYS;

  const integrity = sumIntegrity(baselineRead.integrity, afterRead.integrity);
  const status =
    integrity.unanalyzed > 0 ? "held_unanalyzed" : baselineTooEarly ? "too_early" : "ready";

  return {
    status,
    code,
    fixMoment: afterSinceIso,
    multiEnvironment,
    baseline: baselineRead.window,
    baselineTooEarly,
    baselineHistoryDays,
    after: afterRead.window,
    afterBuckets: buildAfterBuckets(afterSinceMs, afterUntilMs, afterRead.analyzed),
    integrity,
    analyzerVersionChanged,
    scopeFilters,
  } satisfies MonitoringFixOutcomeResult;
});
