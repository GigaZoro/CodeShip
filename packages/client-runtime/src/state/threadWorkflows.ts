import { msg, t } from "@t3tools/shared/i18n";
import {
  type ChatAttachment,
  isCompactionCommandMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const MERGE_BACK_BLOCKING_RUN_STATUSES = new Set<Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

export type QueuedRunWaitReason =
  | "update_drain"
  | "quota"
  | "repo_cap"
  | "failure"
  | "restart"
  | "held";

/** Why a queued run has not started yet on an idle thread, or null when it waits only behind live work. */
export function deriveQueuedRunWaitReason(
  run: Pick<
    Run,
    | "queueHeldByUpdateDrain"
    | "queueWaitingForQuota"
    | "queueHeldByRepoCap"
    | "queueHeldByFailure"
    | "queueHeldByRestart"
    | "queueHeld"
  >,
): QueuedRunWaitReason | null {
  if (run.queueHeldByUpdateDrain === true) return "update_drain";
  if (run.queueWaitingForQuota === true) return "quota";
  if (run.queueHeldByRepoCap === true) return "repo_cap";
  if (run.queueHeldByFailure !== undefined) return "failure";
  if (run.queueHeldByRestart === true) return "restart";
  if (run.queueHeld === true) return "held";
  return null;
}

const QUEUED_RUN_WAIT_REASON_MESSAGES = {
  update_drain: msg("Waiting for update"),
  quota: msg("Waiting for usage limit"),
  repo_cap: msg("Waiting for repository slot"),
  failure: msg("Paused after error"),
  restart: msg("Paused after restart"),
  held: msg("Paused"),
} as const satisfies Record<QueuedRunWaitReason, ReturnType<typeof msg>>;

export function queuedRunWaitReasonLabel(
  reason: QueuedRunWaitReason,
  resolve: typeof t = t,
): string {
  return resolve(QUEUED_RUN_WAIT_REASON_MESSAGES[reason]);
}

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
  readonly waitReason?: QueuedRunWaitReason;
  /** Whether this specific row can be steered into the active turn (accounting owner + fresh context). */
  readonly canPromoteToSteer?: boolean;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canPromoteToSteer: boolean;
  /** The active run is a compaction, so promoting a queued message stops it instead of steering. */
  readonly promoteSkipsCompaction: boolean;
  readonly canSendNow: boolean;
  /** The running provider turn can be stopped and restarted with a new message. */
  readonly canStopAndSend: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Projection): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      MERGE_BACK_BLOCKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

function resolveThreadProviderSession(projection: Projection): ProviderSession | null {
  const activeRun = resolveActiveThreadRun(projection);
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  return (
    projection.turnItems?.some(
      (item) => item.runId === runId && item.type === "run_interrupt_request",
    ) ?? false
  );
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactCommandIsActive: boolean;
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactCommandIsActive: input.compactCommandIsActive,
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
    run: projection?.runs.find((run) => run.id === input.activeRunId),
    messages: projection?.messages,
  });
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection. The server still
  // hands off from saved app history, which needs the source provider thread but
  // not its native ref.
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id &&
      thread.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined || message.notification !== undefined,
      )
      .map((message) => message.id),
  );
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

function queuedRunDrainAuthor(message: Message | undefined): "person" | "automatic" {
  return message !== undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined
    ? "person"
    : "automatic";
}

function originalMessageDemandId(threadId: string, messageId: string): string {
  return `demand:${hashTelemetryId(JSON.stringify(["message", threadId, messageId]))}`;
}

function queuedRunCanPromoteToSteer(input: {
  readonly threadId: Projection["thread"]["id"];
  readonly hasMessages: boolean;
  readonly activeRun: Run | null;
  readonly run: Run;
  readonly message: Message | undefined;
  readonly threadCanPromoteToSteer: boolean;
  readonly promoteSkipsCompaction: boolean;
}): boolean {
  if (!input.threadCanPromoteToSteer || input.activeRun === null) return false;
  if (
    !input.promoteSkipsCompaction &&
    (input.run.freshContext === true || input.run.outputSchema !== undefined)
  ) {
    return false;
  }
  if (input.run.readOnlyGuestShare === true && input.activeRun.readOnlyGuestShare !== true) {
    return false;
  }
  const ownerMessage =
    input.message === undefined
      ? !input.hasMessages &&
        input.run.demandId === undefined &&
        input.activeRun.demandId === undefined
      : input.message.context?.guest === undefined &&
        (input.message.createdBy === undefined && input.message.creationSource === undefined
          ? input.message.scheduledTaskId === undefined
          : queuedRunDrainAuthor(input.message) === "person") &&
        (input.run.demandId === undefined ||
          input.run.demandId === originalMessageDemandId(input.threadId, input.message.id));
  if (
    !ownerMessage &&
    !(input.run.demandId != null && input.run.demandId === input.activeRun.demandId)
  ) {
    return false;
  }
  return true;
}

/** Whether a queued row can start immediately on an idle thread. */
export function canSendQueuedRunNow(
  workflow: Pick<ThreadQueueWorkflowState, "canSendNow"> | null | undefined,
  entry: Pick<QueuedThreadRun, "run" | "waitReason">,
): boolean {
  const waitReason = entry.waitReason ?? deriveQueuedRunWaitReason(entry.run);
  return workflow?.canSendNow === true && waitReason !== "update_drain";
}

/** Whether a queued row can steer into the active turn (respecting per-row ownership and freshContext). */
export function canPromoteQueuedRun(
  workflow:
    | Pick<ThreadQueueWorkflowState, "canPromoteToSteer" | "promoteSkipsCompaction">
    | null
    | undefined,
  entry: Pick<QueuedThreadRun, "run" | "canPromoteToSteer">,
): boolean {
  if (entry.canPromoteToSteer !== undefined) return entry.canPromoteToSteer;
  return (
    workflow?.canPromoteToSteer === true &&
    (workflow.promoteSkipsCompaction === true ||
      (entry.run.freshContext !== true && entry.run.outputSchema === undefined))
  );
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: typeof t = t,
): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const activeMessage = projection.messages.find(
    (message) => message.id === activeRun?.userMessageId,
  );
  const promoteSkipsCompaction =
    activeMessage !== undefined && isCompactionCommandMessage(activeMessage);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    );
  const activeRunStopRequested = runStopRequested(projection, activeRun?.id);
  const threadCanPromoteToSteer =
    promoteSkipsCompaction ||
    (!activeRunStopRequested &&
      (((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
        (capabilities === undefined || canSteer)) ||
        (hasSteerableProviderTurn && canSteer)));
  const sortedQueuedRuns = copySorted(
    getUserQueuedThreadRuns(projection),
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return { run, message, drainAuthor: queuedRunDrainAuthor(message) };
  });
  // Automatic drains only hold automatic/agent messages, never a person's client message.
  // Full drains hold both, so a held person run implies every queued author waits on the drain.
  const personHeldByUpdateDrain =
    activeRun === null &&
    sortedQueuedRuns.some(
      ({ run, drainAuthor }) => drainAuthor === "person" && run.queueHeldByUpdateDrain === true,
    );
  const automaticHeldByUpdateDrain =
    activeRun === null &&
    (personHeldByUpdateDrain ||
      sortedQueuedRuns.some(
        ({ run, drainAuthor }) =>
          drainAuthor === "automatic" && run.queueHeldByUpdateDrain === true,
      ));
  const queuedRuns = sortedQueuedRuns.map(({ run, message, drainAuthor }) => {
    const inheritedDrain =
      drainAuthor === "person" ? personHeldByUpdateDrain : automaticHeldByUpdateDrain;
    const waitReason = inheritedDrain ? "update_drain" : deriveQueuedRunWaitReason(run);
    const canPromote = queuedRunCanPromoteToSteer({
      threadId: projection.thread.id,
      hasMessages: projection.messages.length > 0,
      activeRun,
      run,
      message,
      threadCanPromoteToSteer,
      promoteSkipsCompaction,
    });
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
      ...(waitReason === null ? {} : { waitReason }),
      ...(threadCanPromoteToSteer ? { canPromoteToSteer: canPromote } : {}),
    };
  });
  const allQueuedHeldByUpdateDrain =
    queuedRuns.length > 0 && queuedRuns.every((entry) => entry.waitReason === "update_drain");

  return {
    activeRun,
    queuedRuns,
    isHeld: projection.runs.some((run) => run.status === "queued" && run.queueHeld === true),
    canSendNow:
      activeRun === null &&
      !allQueuedHeldByUpdateDrain &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer: threadCanPromoteToSteer,
    promoteSkipsCompaction,
    canStopAndSend:
      hasSteerableProviderTurn &&
      capabilities?.supportsInterrupt === true &&
      capabilities.supportsSteeringByInterruptRestart,
  };
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  if (input.capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const capabilities = input.capabilities;
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
