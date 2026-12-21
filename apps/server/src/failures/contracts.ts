import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { isVerificationCommand, provesCheckPassed } from "../peer/ThreadIntent.ts";

export const recordFixClaim = Effect.fn("FailureLedger.fixClaim")(function* (
  sql: SqlClient.SqlClient,
  message: { id: string; threadId: string; text: string },
  occurredAt: string,
) {
  if (
    !/^\s*(?:\*\*)?(?:(?:I(?:'ve| have)?|We(?:'ve| have)?)\s+)?(?:fixed|resolved)\b/i.test(
      message.text,
    )
  )
    return;
  const [fix] = yield* sql<{ started_at: string }>`
    SELECT started_at FROM monitoring_fix_chats WHERE thread_id=${message.threadId}
  `;
  if (!fix) return;
  const [landed] = yield* sql`SELECT 1 FROM orchestration_v2_projection_threads t,
    json_each(t.payload_json,'$.pullRequests') pr WHERE t.thread_id=${message.threadId}
    AND json_extract(pr.value,'$.snapshot.state')='merged'
    AND json_extract(pr.value,'$.snapshot.mergedAt') BETWEEN ${fix.started_at} AND ${occurredAt}
    AND json_extract(pr.value,'$.repository') IS NOT NULL
    AND coalesce(json_extract(pr.value,'$.endedWatch.headSha'),json_extract(pr.value,'$.watch.headSha')) IS NOT NULL LIMIT 1`;
  if (landed) return;
  const receipts = yield* sql<{
    command: string;
    status: string;
    exit_code: number | null;
    expected_assertion: string | null;
    pipefail: number | null;
  }>`
    SELECT command,status,exit_code,expected_assertion,pipefail FROM command_runs
    WHERE thread_id=${message.threadId} AND ended_at BETWEEN ${fix.started_at} AND ${occurredAt}
    ORDER BY ended_at DESC
  `;
  const proof = receipts.find(({ command }) => isVerificationCommand(command));
  if (
    proof?.status === "exited" &&
    proof.exit_code === 0 &&
    proof.expected_assertion === null &&
    provesCheckPassed(proof.command, { pipefail: proof.pipefail === 1 })
  )
    return;
  yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
    VALUES(${"fix:" + message.id},'codeship','fix_report','contract_violation','unverified_fix',${occurredAt},
      json_object('threadId',${message.threadId},'messageId',${message.id}))
    ON CONFLICT(attempt_id) DO NOTHING`;
});

export const recordScheduledReceipt = Effect.fn("FailureLedger.scheduledReceipt")(function* (
  sql: SqlClient.SqlClient,
  messageId: string,
  threadId: string,
  occurredAt: string,
  settlement: {
    readonly timedOut: boolean;
    readonly resultRun?: { readonly status: string } | undefined;
  },
) {
  if (settlement.timedOut || settlement.resultRun?.status !== "completed") return;
  const prefix = "scheduled-task-message:";
  if (!messageId.startsWith(prefix)) return;
  const key = messageId.slice(prefix.length);
  yield* sql`INSERT INTO failure_events(attempt_id,producer,stage,class,code,occurred_at,evidence)
    SELECT 'schedule-receipt:'||run_id,'codeship','scheduled_final','contract_violation',
      'missing_run_receipt',${occurredAt},json_object('runId',run_id,'threadId',${threadId})
    FROM scheduled_task_runs WHERE (prompt_message_id=${messageId} OR
        (prompt_message_id IS NULL AND run_id IN (${key},${key.replace(/:scheduled$/, ":catch_up")})))
      AND thread_id=${threadId}
      AND outcome='succeeded' AND reported_outcome IS NULL
    ON CONFLICT(attempt_id) DO NOTHING`;
});
