import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { SUBAGENT_REPLY_TURN_ITEM_TYPES } from "@t3tools/provider-core/server/subagentProjection";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { resultFingerprint } from "../orchestration-v2/taskResultReadEvidence.ts";

export const peerResultHold =
  "Remote delegate is waiting for its peer to confirm the result of this run";

/** Match the whole reply before the follower adds a model note for its own parent. */
export const delegateResultReceipt = (
  parentEnvironmentId: EnvironmentId,
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  runId: string,
  reply: string,
) =>
  resultFingerprint(
    JSON.stringify([parentEnvironmentId, parentThreadId, childThreadId, runId, reply]),
  );

type Delegate = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "worktreePath" | "branch" | "delegatedFrom" | "linkOrigin"
>;

const replyPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      text: Schema.optional(Schema.String),
      markdown: Schema.optional(Schema.String),
      streaming: Schema.optional(Schema.Boolean),
    }),
  ),
);

// Both the acknowledgement and the last removal check need the same reply. Limit the lookup
// to the newest run and its last reply. If it is incomplete or ambiguous, retain the checkout.
const currentResult = Effect.fn("DelegateResultReceipt.current")(function* (
  sql: SqlClient.SqlClient,
  owner: Delegate,
) {
  const parent = owner.delegatedFrom;
  if (!parent || !owner.linkOrigin || !owner.worktreePath || !owner.branch) return undefined;
  const [row] = yield* sql<{
    run_id: string;
    type: string;
    status: string;
    payload_json: string;
  }>`SELECT r.run_id, i.type, i.status, i.payload_json FROM (
    SELECT run_id, status, completed_at FROM orchestration_v2_projection_runs
    WHERE thread_id=${owner.id} ORDER BY ordinal DESC LIMIT 1
  ) r JOIN orchestration_v2_projection_turn_items i ON i.run_id=r.run_id
  WHERE r.status='completed' AND r.completed_at IS NOT NULL AND i.thread_id=${owner.id}
    AND i.type IN ${sql.in(SUBAGENT_REPLY_TURN_ITEM_TYPES)}
  ORDER BY i.ordinal DESC, i.turn_item_id DESC LIMIT 1`.pipe(NodeSqliteClient.readOnly);
  if (!row || row.status !== "completed") return undefined;
  const data = Option.getOrUndefined(replyPayload(row.payload_json));
  if (data?.streaming) return undefined;
  const reply = row.type === "assistant_message" ? data?.text : data?.markdown;
  if (!reply?.trim()) return undefined;
  return {
    thread_id: owner.id,
    run_id: row.run_id,
    project_id: owner.projectId,
    worktree_path: owner.worktreePath,
    branch: owner.branch,
    session_id: owner.linkOrigin.sessionId,
    parent_environment_id: parent.environmentId,
    parent_thread_id: parent.threadId,
    fingerprint: delegateResultReceipt(
      parent.environmentId,
      parent.threadId,
      owner.id,
      row.run_id,
      reply,
    ),
  };
});

export const peerReceivedResult = Effect.fn("DelegateResultReceipt.received")(function* (
  sql: SqlClient.SqlClient,
  owner: Delegate,
  runId: string,
) {
  if (!owner.delegatedFrom || !owner.linkOrigin || !owner.worktreePath || !owner.branch)
    return false;
  // Most pending lookups have no receipt. Avoid loading the reply for those reads.
  const [receipt] = yield* sql<{
    fingerprint: string;
  }>`SELECT fingerprint FROM delegate_result_receipts
    WHERE thread_id=${owner.id} AND run_id=${runId}
    AND project_id=${owner.projectId} AND worktree_path=${owner.worktreePath}
    AND branch=${owner.branch} AND session_id=${owner.linkOrigin.sessionId}
    AND parent_environment_id=${owner.delegatedFrom.environmentId}
    AND parent_thread_id=${owner.delegatedFrom.threadId}`.pipe(NodeSqliteClient.readOnly);
  if (!receipt) return false;
  const current = yield* currentResult(sql, owner);
  return current?.run_id === runId && current.fingerprint === receipt.fingerprint;
});

// The link credential identifies the launch. The sender header can only narrow access.
// A generic read or settlement, including one by the helper, proves nothing.
export const recordDelegateReceipt = Effect.fn("DelegateResultReceipt.record")(function* (
  sql: SqlClient.SqlClient,
  scope: McpInvocationScope,
  owner: Delegate,
) {
  const { client } = scope;
  const parent = owner.delegatedFrom;
  if (
    !parent ||
    !client?.delegateReceipt ||
    scope.thread !== undefined ||
    client.linked !== true ||
    client.access === "read-only" ||
    client.sessionId !== owner.linkOrigin?.sessionId ||
    client.linkedFrom !== parent.environmentId ||
    client.senderThread?.environmentId !== parent.environmentId ||
    client.senderThread.threadId !== parent.threadId
  )
    return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const current = yield* currentResult(sql, owner);
      if (!current || current.fingerprint !== client.delegateReceipt) return;
      yield* sql`INSERT INTO delegate_result_receipts ${sql.insert(current)}
      ON CONFLICT(thread_id) DO UPDATE SET
        run_id=excluded.run_id, project_id=excluded.project_id, worktree_path=excluded.worktree_path,
        branch=excluded.branch, session_id=excluded.session_id, parent_environment_id=excluded.parent_environment_id,
        parent_thread_id=excluded.parent_thread_id, fingerprint=excluded.fingerprint
      WHERE run_id <> excluded.run_id`;
    }),
  );
});
