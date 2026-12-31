import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";

// Which run a thread shows as its latest, as SQL text without parameters. The release command
// reads the database without a server, and a request for any other run is withdrawn as superseded.

/** Mirrors idleCompactionOf, including JavaScript trim whitespace. */
export const idleCompactionMessageSql = (message: string) => `(
  ${message}.role = 'user'
  AND lower(trim(json_extract(${message}.payload_json, '$.text'),
    char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
      8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
  )) = '${IDLE_COMPACTION_TEXT}'
  AND coalesce(json_array_length(${message}.payload_json, '$.attachments'), 0) = 0
  AND (
    json_extract(${message}.payload_json, '$.idleCompaction') IS NOT NULL
    OR (
      json_extract(${message}.payload_json, '$.createdBy') = 'agent'
      AND json_extract(${message}.payload_json, '$.creationSource') = 'server'
    )
  )
)`;

/** Mirrors isSilentRunForShell. */
export const silentRunSql = (run: string) => `(
  ${run}.status <> 'failed'
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages prompt
    WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
      AND ${idleCompactionMessageSql("prompt")}
  ) AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items compaction
    WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
      AND compaction.type = 'compaction'
      AND compaction.status = 'failed'
  )
)`;

/** Picks from one thread's `candidate` runs the newest not held or outlived before it started, matching latestUnheldRun. */
export const PRESENTED_RUN_SQL = `NOT (
    candidate.status = 'queued'
    AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
  )
  AND NOT (
    candidate.status = 'cancelled'
    AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
    AND candidate.completed_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs earlier
      WHERE earlier.thread_id = candidate.thread_id
        AND earlier.ordinal < candidate.ordinal
        AND earlier.status <> 'queued'
        AND NOT ${silentRunSql("earlier")}
        AND (
          earlier.completed_at IS NULL
          OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
        )
    )
  )
  AND NOT ${silentRunSql("candidate")}
ORDER BY candidate.ordinal DESC, candidate.run_id DESC
LIMIT 1`;

/** Mirrors latestExecutedRun: excludes queued and never-started cancelled runs. */
export const latestExecutedRunIdSql = (threadId: string) => `
SELECT latest.run_id FROM orchestration_v2_projection_runs latest
WHERE latest.thread_id = ${threadId}
  AND latest.status <> 'queued'
  AND NOT (
    latest.status = 'cancelled'
    AND json_extract(latest.payload_json, '$.startedAt') IS NULL
  )
ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
  latest.ordinal DESC, latest.run_id DESC
LIMIT 1`;

/** The item with the error that ended a run, matching latestRootProviderFailure. */
export const latestRootFailureItemIdSql = (run: string) => `
SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
WHERE error.thread_id = ${run}.thread_id AND error.run_id = ${run}.run_id
  AND error.type = 'error' AND error.status = 'failed'
  AND error.node_id IS json_extract(${run}.payload_json, '$.rootNodeId')
ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
LIMIT 1`;

/** The error of the session that serves a thread now. */
export const threadLastErrorSql = (thread: string) => `(
  SELECT json_extract(session.payload_json, '$.lastError')
  -- Keep bindings outermost: one provider instance can hold every session.
  FROM orchestration_v2_projection_provider_session_bindings binding
  CROSS JOIN orchestration_v2_projection_provider_sessions session
    ON session.provider_session_id = binding.provider_session_id
  WHERE binding.thread_id = ${thread}.thread_id
    AND session.provider_instance_id = ${thread}.provider_instance_id
  ORDER BY session.updated_at DESC, session.provider_session_id DESC
  LIMIT 1
)`;

/**
 * The id of the latest run in the shell of a row of the threads table. A run that stopped at a
 * usage limit stays the latest over later runs that never started (usageLimitRunPresentedAsLatest).
 */
export const shellLatestRunIdSql = (thread: string) => `coalesce((
  SELECT limited.run_id FROM orchestration_v2_projection_runs limited
  WHERE limited.status = 'failed'
    AND limited.run_id = (${latestExecutedRunIdSql(`${thread}.thread_id`)})
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items item
      WHERE item.turn_item_id = (${latestRootFailureItemIdSql("limited")})
        AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
        AND coalesce(
          ${threadLastErrorSql(thread)},
          json_extract(item.payload_json, '$.failure.message')
        ) IS json_extract(item.payload_json, '$.failure.message')
    )
), (
  SELECT candidate.run_id FROM orchestration_v2_projection_runs candidate
  WHERE candidate.thread_id = ${thread}.thread_id AND ${PRESENTED_RUN_SQL}
))`;
