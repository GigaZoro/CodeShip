import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

export const PROVIDER_TURNED_OFF_FOR_PROJECT = "Provider turned off for this project.";

/** Acceptance and receipts cannot commit atomically; reuse message ids for at-least-once delivery. */
function isUndeliveredMailboxSteer(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  messageId: MessageId,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === messageId);
  if (message?.delegatedCompletion === undefined) return false;
  const run = projection.runs.find((candidate) => candidate.id === message.runId);
  return (
    run !== undefined &&
    run.userMessageId !== message.id &&
    (["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status) ||
      latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status ===
        "completed")
  );
}

/** A run with a wake open, in the words of `..._runs_delegated_delivery_idx`, so SQLite uses it. */
export const completionDeliverySql = `
  CASE WHEN json_valid(payload_json)
    THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
    ELSE 0 END
`;

interface CompletionWake {
  readonly parentRunId: RunId;
  readonly generation: number;
  readonly messageId: MessageId;
}

/** A wake's delivery until it is replaced or settled. */
export function openCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
  completion: CompletionWake,
) {
  const parentRun = projection.runs.find((run) => run.id === completion.parentRunId);
  const cohort = parentRun?.delegatedCompletion;
  const delivery = cohort?.delivery;
  if (
    parentRun === undefined ||
    cohort?.disposition !== "open" ||
    delivery == null ||
    delivery.generation !== completion.generation ||
    delivery.messageId !== completion.messageId
  ) {
    return undefined;
  }
  return { parentRun, cohort, delivery };
}

/**
 * A wake's delivery while it still has to be sent; undefined once it was sent, replaced or settled,
 * or when no result is left in it.
 * Only stored state decides this: a request can be older than the send it asks for.
 */
export function unsentCompletionDelivery(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  completion: CompletionWake,
) {
  const open = openCompletionDelivery(projection, completion);
  if (open === undefined || open.delivery.taskIds.length === 0) return undefined;
  const { delivery } = open;
  const message = projection.messages.find((candidate) => candidate.id === completion.messageId);
  const sent =
    message !== undefined &&
    // The commit that sends a wake drops its hold and its missed run.
    delivery.held === undefined &&
    delivery.missedByRunId === undefined &&
    !isUndeliveredMailboxSteer(projection, message.id);
  if (sent) return undefined;
  const missedRun = projection.runs.find((run) => run.id === message?.runId);
  const wasCut =
    missedRun !== undefined &&
    ["interrupted", "cancelled", "rolled_back"].includes(missedRun.status);
  return {
    ...open,
    /** The run that missed the wake as a steer; a run that was cut short holds no place for it. */
    queuesBehindRunId: wasCut ? undefined : missedRun?.id,
  };
}
