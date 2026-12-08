import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Reverse map from WEAK_POINT_TEXT titles to MonitoringFindingCode for backfilling pre-ledger
 * `monitoring-fix:` threads. Frozen in this migration so later copy edits cannot change history.
 */
const WEAK_POINT_TITLE_TO_CODE: Readonly<Record<string, string>> = {
  "Stopped by usage limits": "usage_limit",
  "Runs failed": "run_failures",
  "Runs retried": "retries",
  "Restarted to steer": "steering_restarts",
  "Stopped by hand": "user_interrupts",
  "Waited in the queue": "long_queue",
  "Slow commands": "slow_command",
  "Same command again and again": "repeated_command",
  "Failing commands": "failing_commands",
  "Waited on approvals": "approval_wait",
  "Waited on helpers": "delegate_wait",
  "Low prompt-cache reuse": "low_cache_reuse",
  "Context compacted": "context_compacted",
  "Context nearly full": "context_pressure",
  "Lots of back-and-forth": "many_prompts",
  "Reopened after settling": "reopened",
};

const FIX_TITLE_PREFIX = "Fix weak point: ";

function codeFromTitle(title: string): string | null {
  if (!title.startsWith(FIX_TITLE_PREFIX)) return null;
  return WEAK_POINT_TITLE_TO_CODE[title.slice(FIX_TITLE_PREFIX.length)] ?? null;
}

function codeFromMessage(text: string | null): string | null {
  if (text === null) return null;
  const match = /^Weak point:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return null;
  return WEAK_POINT_TITLE_TO_CODE[match[1].trim()] ?? null;
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Stores only what cannot be derived later: live thread status is always read from the thread
  // shell, and verdicts recompute windows from current analyses rather than the display snapshot.
  yield* sql`
    CREATE TABLE monitoring_fix_chats (
      thread_id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      started_at TEXT NOT NULL,
      scope_json TEXT,
      environment_id TEXT NOT NULL,
      analyzer_version INTEGER,
      dismissed_at TEXT,
      snapshot_hit_chats INTEGER,
      snapshot_scope_chats INTEGER,
      snapshot_wasted_ms INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX monitoring_fix_chats_started_at
    ON monitoring_fix_chats (started_at DESC, thread_id DESC)
  `;
  yield* sql`
    CREATE INDEX monitoring_fix_chats_code_started_at
    ON monitoring_fix_chats (code, started_at DESC)
  `;

  // Backfill existing `monitoring-fix:` threads from their title (or opening message if renamed).
  const existing = yield* sql<{
    readonly thread_id: string;
    readonly title: string;
    readonly created_at: string;
    readonly first_message_text: string | null;
  }>`
    SELECT
      t.thread_id,
      t.title,
      t.created_at,
      (
        SELECT CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json, '$.text') END
        FROM orchestration_v2_projection_messages m
        WHERE m.thread_id = t.thread_id AND m.role = 'user'
        ORDER BY m.created_at ASC, m.message_id ASC
        LIMIT 1
      ) AS first_message_text
    FROM orchestration_v2_projection_threads t
    WHERE t.thread_id LIKE 'monitoring-fix:%'
  `;

  for (const row of existing) {
    const code = codeFromTitle(row.title) ?? codeFromMessage(row.first_message_text);
    if (code === null) continue;
    yield* sql`
      INSERT OR IGNORE INTO monitoring_fix_chats (
        thread_id,
        code,
        started_at,
        scope_json,
        environment_id,
        analyzer_version,
        dismissed_at,
        snapshot_hit_chats,
        snapshot_scope_chats,
        snapshot_wasted_ms
      )
      VALUES (
        ${row.thread_id},
        ${code},
        ${row.created_at},
        NULL,
        '',
        NULL,
        NULL,
        NULL,
        NULL,
        NULL
      )
    `;
  }
});
