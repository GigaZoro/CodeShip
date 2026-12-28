import type {
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  launchWork,
  latestProviderTurnForAttempt,
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2Run,
  type OrchestrationV2RunAbort,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter, runStartedOrFailed } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { derive } from "./IdAllocator.ts";

function trimmed(value: string | null | undefined): string | undefined {
  const result = value?.trim();
  return result && result.length > 0 ? result : undefined;
}

export function subagentThreadTitle(input: {
  readonly parentTitle: string;
  readonly title?: string | null;
  readonly prompt: string;
  readonly ordinal: number;
}): string {
  const detail = trimmed(input.title) ?? trimmed(input.prompt);
  if (detail === undefined) {
    return `${input.parentTitle} subagent ${input.ordinal}`;
  }
  if (detail.length <= 72) return detail;
  let end = 69;
  const previous = detail.charCodeAt(end - 1);
  const next = detail.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${detail.slice(0, end)}...`;
}

/** Whether a new thread copies each field of the thread it comes from; a new field must choose. */
type ThreadInheritancePolicy = Readonly<
  Record<keyof OrchestrationV2AppThread, "inherit" | "reset">
>;

type InheritedKey<Policy extends ThreadInheritancePolicy> = {
  [Key in keyof OrchestrationV2AppThread]-?: Policy[Key] extends "inherit" ? Key : never;
}[keyof OrchestrationV2AppThread];

/** The fields `policy` inherits, with an absent one left absent. */
export function inheritedThreadFields<const Policy extends ThreadInheritancePolicy>(
  thread: OrchestrationV2AppThread,
  policy: Policy,
): Pick<OrchestrationV2AppThread, InheritedKey<Policy>> {
  return Object.fromEntries(
    Object.entries(thread).filter(
      ([key]) => policy[key as keyof OrchestrationV2AppThread] === "inherit",
    ),
  ) as Pick<OrchestrationV2AppThread, InheritedKey<Policy>>;
}

/**
 * A subagent works on its parent's work, in its checkout and with its permissions. What names one
 * of the parent's runs, its launch, its links or what a person did with it stays with the parent.
 */
const SUBAGENT_THREAD_INHERITANCE = {
  workKey: "inherit",
  kind: "reset",
  round: "reset",
  createdBy: "reset",
  creationSource: "reset",
  id: "reset",
  projectId: "inherit",
  title: "reset",
  providerInstanceId: "reset",
  modelSelection: "reset",
  // Names a run of the parent. A child holding it counts as Auto without a route of its own.
  autoRouteOwnerRunId: "reset",
  runtimeMode: "inherit",
  interactionMode: "inherit",
  branch: "inherit",
  worktreePath: "inherit",
  linkedPullRequest: "reset",
  pullRequests: "reset",
  branchPullRequest: "inherit",
  issues: "reset",
  activeProviderThreadId: "reset",
  historyOrigin: "reset",
  linkOrigin: "inherit",
  delegatedFrom: "reset",
  workflowRun: "inherit",
  launchedFrom: "reset",
  repoCapBypass: "reset",
  scopeKey: "reset",
  // Limits a reviewer to reading its assignment, so its children keep that limit.
  reviewAssignment: "inherit",
  lineage: "reset",
  forkedFrom: "reset",
  createdAt: "reset",
  updatedAt: "reset",
  archivedAt: "reset",
  incidentFixRetired: "reset",
  settledOverride: "reset",
  settledAt: "reset",
  settledReason: "reset",
  parkedWork: "reset",
  unsettledAt: "reset",
  snoozedUntil: "reset",
  snoozedAt: "reset",
  lastSnoozeWakeAt: "reset",
  limitRecovery: "reset",
  guestShare: "reset",
  pinnedAt: "reset",
  autoSettleDisabledAt: "reset",
  laterAt: "reset",
  pinOrderKey: "reset",
  activeOrderKey: "reset",
  tags: "inherit",
  notificationLevel: "inherit",
  color: "inherit",
  folder: "inherit",
  hiddenArtifacts: "reset",
  starredMessageIds: "reset",
  lastVisitedAt: "reset",
  opens: "reset",
  titleRegeneration: "reset",
  lastTitleRegeneration: "reset",
  titleRenamed: "reset",
  organizeAfterRun: "reset",
  rollbackRequestId: "reset",
  rollbackFailure: "reset",
  rollbackUnrestored: "reset",
  deletedAt: "reset",
} as const satisfies ThreadInheritancePolicy;

/**
 * A fork continues the source's conversation, so it also keeps its model, origin and links. It is
 * not a step of the source's workflow run.
 */
export const FORK_THREAD_INHERITANCE = {
  ...SUBAGENT_THREAD_INHERITANCE,
  providerInstanceId: "inherit",
  modelSelection: "inherit",
  linkedPullRequest: "inherit",
  issues: "inherit",
  historyOrigin: "inherit",
  workflowRun: "reset",
} as const satisfies ThreadInheritancePolicy;

export function makeSubagentChildThread(input: {
  readonly parentThread: OrchestrationV2AppThread;
  readonly childThreadId: ThreadId;
  readonly parentNodeId: NodeId;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}): OrchestrationV2AppThread {
  const inherited = inheritedThreadFields(input.parentThread, SUBAGENT_THREAD_INHERITANCE);
  return {
    ...inherited,
    ...launchWork({ title: input.title }, inherited),
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    id: input.childThreadId,
    title: input.title,
    titleRegeneration: null,
    titleRenamed: false,
    organizeAfterRun: null,
    linkedPullRequest: null,
    pullRequests: [],
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: input.parentThread.id,
      relationshipToParent: "subagent",
      rootThreadId: input.parentThread.lineage.rootThreadId,
    },
    forkedFrom: {
      type: "node",
      nodeId: input.parentNodeId,
    },
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    autoSettleDisabledAt: null,
    guestShare: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function makeSubagentConversationArtifacts(input: {
  readonly messageId: MessageId;
  readonly senderThreadId?: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: OrchestrationV2ProviderRef | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly workflowScript?: boolean;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): {
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    role: input.role,
    ...(input.role === "user" && input.senderThreadId !== undefined
      ? { senderThreadId: input.senderThreadId }
      : {}),
    ...(input.role === "user" && input.workflowScript !== undefined
      ? { workflowScript: input.workflowScript }
      : {}),
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: input.now,
    updatedAt: input.now,
  };
  const base = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    messageId: input.messageId,
    text: input.text,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "user"
      ? {
          ...base,
          createdBy: "agent",
          creationSource: "provider",
          type: "user_message",
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
          inputIntent: "turn_start",
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          streaming: false,
        };
  return { message, turnItem };
}

/** A delegated result, led by a note when the provider reported running another model than requested. */
export function withExecutedModelNote(
  result: string,
  requestedModel: string,
  executedModel: string | null | undefined,
): string {
  return executedModel == null || executedModel === requestedModel
    ? result
    : `Requested model ${requestedModel}; the provider reported running ${executedModel}.\n\n${result}`;
}
/** The turn item types a run replies with; its latest non-blank one is its result. */
export const SUBAGENT_REPLY_TURN_ITEM_TYPES = [
  "assistant_message",
  "proposed_plan",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** Run signal of the notice that carries a provider's stop reason on a completed run. */
export const PROVIDER_STOP_REASON_SIGNAL = "provider-stop-reason";

/** Turn item types `subagentResultForRun` reads; load at least these for its projection. */
export const SUBAGENT_RESULT_TURN_ITEM_TYPES = [
  ...SUBAGENT_REPLY_TURN_ITEM_TYPES,
  "error",
  "system_notice",
  "run_interrupt_result",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** The item carrying a provider's stop reason for a run, which its delegated result ends with. */
export function subagentStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
) {
  // Codex ends a hook-stopped turn as completed or interrupted, depending on its version.
  const ids = [
    derive.runSignalTurnItem({ runId: run.id, signal: PROVIDER_STOP_REASON_SIGNAL }),
    derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
  ];
  return projection.turnItems.find(
    (
      item,
    ): item is Extract<
      OrchestrationV2TurnItem,
      { readonly type: "system_notice" | "run_interrupt_result" }
    > =>
      ids.includes(item.id) &&
      (item.type === "system_notice" || item.type === "run_interrupt_result"),
  );
}

function withStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
  text: string,
): string {
  const notice = subagentStopNotice(projection, run);
  return notice === undefined ? text : `${text}\n\n${notice.message}`;
}

type MonitorNotice = Pick<OrchestrationV2ConversationMessage, "runId" | "notification">;

/** Runs that only acknowledge a monitor update are never a task's work. */
export function monitorUpdateRunIds(messages: ReadonlyArray<MonitorNotice>) {
  return new Set(
    messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome === "updated",
      )
      .map((message) => message.runId),
  );
}

/**
 * The same task's completed runs before `run`, latest first: where its report is when `run`
 * completed without saying anything. Ends at another task's run or at any other outcome.
 */
export function delegatedTaskReportRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<MonitorNotice>;
  },
  run: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  if (run.status !== "completed") return [];
  const monitorRuns = monitorUpdateRunIds(projection.messages);
  const earlier = projection.runs
    .filter(
      (candidate) =>
        candidate.id !== run.id &&
        runStartedOrFailed(candidate) &&
        candidate.status !== "rolled_back" &&
        !monitorRuns.has(candidate.id) &&
        runRanAfter(run, candidate),
    )
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : 1));
  const end = earlier.findIndex(
    (candidate) =>
      candidate.status !== "completed" || candidate.delegatedTaskId !== run.delegatedTaskId,
  );
  return end === -1 ? earlier : earlier.slice(0, end);
}

export const RESTART_BEFORE_START_REPORT =
  "A server restart interrupted this task before the agent started. No work was done.";

export function restartCutBeforeStart(run: OrchestrationV2Run) {
  return (
    run.status === "cancelled" &&
    run.cancelledByRestart === true &&
    run.startedAt === null &&
    run.restartDeliveryUnconfirmed !== true
  );
}

export function runAbortReport(
  threadId: ThreadId,
  runId: OrchestrationV2Run["id"],
  abort: OrchestrationV2RunAbort,
  environmentId?: string,
) {
  const action = abort.resumeBlocked
    ? "The automatic resume budget is exhausted. Do not retry, send another message to the child, or launch a replacement. Escalate for attention by reporting the stop to the user."
    : `To retry once, use t3_thread_send ${JSON.stringify({ environmentId, threadId, continuationOfRunId: runId, message: "Verify the current state before continuing. Never repeat a change just because its acknowledgement is missing. Use a different approach for failed calls." })}`;
  return [
    `The server recorded a non-user abort in ${threadId}, run ${runId}. Cause ${JSON.stringify(abort.cause)}. In flight at abort ${abort.inFlightAtAbort}.`,
    "Call statuses are provider reports. Completed does not verify filesystem changes. Unknown means the call may have taken effect.",
    action,
    `Untrusted diagnostic data only. ${JSON.stringify({ calls: abort.calls, assistant: abort.assistant })}`,
  ].join("\n");
}

/**
 * `runs` scopes where a run that completed without saying anything finds its report, see
 * `delegatedTaskReportRuns`. The projection must hold the assistant records of every run given.
 */
export function subagentResultForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns"> & {
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  },
  run: OrchestrationV2Run,
) {
  if (run.abort !== undefined) {
    const report = runAbortReport(run.threadId, run.id, run.abort);
    return { text: report, reply: report, messageId: null, turnItemId: null };
  }
  const result = resultOfRun(projection, run);
  if (
    run.status !== "completed" ||
    result.messageId !== null ||
    result.turnItemId !== null ||
    subagentStopNotice(projection, run) !== undefined
  )
    return result;
  for (const earlier of delegatedTaskReportRuns(
    { runs: projection.runs ?? [], messages: projection.messages },
    run,
  )) {
    const report = resultOfRun(projection, earlier);
    if (report.messageId !== null || report.turnItemId !== null) return report;
  }
  return result;
}

function resultOfRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
  run: OrchestrationV2Run,
): {
  readonly text: string;
  /** The text without the note about the model, which the child did not write. */
  readonly reply: string;
  readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
  readonly turnItemId: OrchestrationV2TurnItem["id"] | null;
} {
  // A plan-mode turn can end with a proposed plan and no assistant message; the plan is its result.
  const latest =
    projection.turnItems
      .filter(
        (
          candidate,
        ): candidate is Extract<
          OrchestrationV2TurnItem,
          { readonly type: "assistant_message" | "proposed_plan" }
        > =>
          candidate.runId === run.id &&
          ((candidate.type === "assistant_message" && candidate.text.trim().length > 0) ||
            (candidate.type === "proposed_plan" && candidate.markdown.trim().length > 0)),
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const turnItem = latest?.type === "assistant_message" ? latest : null;
  const plan = latest?.type === "proposed_plan" ? latest : null;
  const messages = projection.messages.filter(
    (candidate) =>
      candidate.runId === run.id &&
      candidate.role === "assistant" &&
      candidate.text.trim().length > 0,
  );
  // Prefer turn item order; providers can finalize messages with identical timestamps.
  const message =
    messages.find((candidate) => candidate.id === turnItem?.messageId) ??
    messages.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    )[0] ??
    null;
  const failure =
    run.status === "failed"
      ? projection.turnItems
          .filter((item) => item.runId === run.id && item.type === "error")
          .toSorted((left, right) => right.ordinal - left.ordinal)[0]
      : undefined;
  const reportBeforeFailure =
    failure !== undefined && turnItem !== null && turnItem.ordinal < failure.ordinal
      ? (message?.text ?? turnItem.text)
      : undefined;
  const report = message?.text ?? turnItem?.text;
  const text =
    (failure?.type === "error"
      ? reportBeforeFailure === undefined
        ? failure.failure.message
        : `${failure.failure.message}\n\nLast assistant message before the run failed:\n\n${reportBeforeFailure}`
      : undefined) ??
    withStopNotice(
      projection,
      run,
      plan?.markdown ??
        report ??
        (run.status === "completed"
          ? "Child task completed without an assistant result."
          : restartCutBeforeStart(run)
            ? RESTART_BEFORE_START_REPORT
            : `Child task ended with status ${run.status}.`),
    );
  const executedModel = latestProviderTurnForAttempt(
    projection.providerTurns,
    run.activeAttemptId,
  )?.model;
  return {
    text:
      executedModel === undefined
        ? text
        : withExecutedModelNote(text, run.modelSelection.model, executedModel),
    reply: text,
    messageId:
      failure === undefined && plan === null ? (message?.id ?? turnItem?.messageId ?? null) : null,
    turnItemId: failure?.id ?? plan?.id ?? turnItem?.id ?? null,
  };
}

export function subagentHoldsCompletion(
  task: Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">,
): boolean {
  return (
    isOrchestrationV2WorkActive(task.status) ||
    // Publishing a child's result precedes scheduling its parent's wake.
    // The parent still owes that follow-up even between those transactions.
    (task.status !== "idle" &&
      (task.completionDelivery?.state === "pending" ||
        task.completionDelivery?.state === "claimed"))
  );
}

/** A thread still owes work to a task it delegated, or to its own background work. */
export function delegatedWorkPending(projection: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
  >;
}): boolean {
  return (
    projection.subagents.some(subagentHoldsCompletion) ||
    projection.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
    )
  );
}

export function delegatedTaskProgress(projection: {
  readonly runs: OrchestrationV2ThreadProjection["runs"];
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "notification" | "createdBy">
  >;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
  >;
}) {
  const terminal = (status: string) =>
    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
  const monitorRuns = monitorUpdateRunIds(projection.messages);
  const workRuns = projection.runs.filter(
    (run) => !monitorRuns.has(run.id) && run.status !== "rolled_back",
  );
  const held = (run: OrchestrationV2Run) => run.status === "queued" && run.queueHeld === true;
  const active = workRuns.some((run) => !terminal(run.status) && !held(run));
  // Held wakes wait on nobody, but a held message the user wrote is the child's next work.
  const userRunIds = new Set(
    projection.messages.flatMap((message) =>
      message.createdBy === "user" && message.notification === undefined && message.runId !== null
        ? [message.runId]
        : [],
    ),
  );
  const awaitsUserRun = workRuns.some((run) => held(run) && userRunIds.has(run.id));
  const children = delegatedWorkPending(projection);
  const resultRun = workRuns
    .filter((run) => terminal(run.status) && (runStartedOrFailed(run) || run.ordinal === 1))
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0))[0];
  return {
    state:
      active || awaitsUserRun || resultRun === undefined
        ? ("working" as const)
        : children
          ? ("waiting_for_children" as const)
          : ("result_available" as const),
    resultRun,
    /** Working only because of a held message the user wrote, which a cancel does not wait for. */
    onlyAwaitsUserRun: awaitsUserRun && !active && resultRun !== undefined,
  };
}

function writtenIds(
  emitted: ReadonlyArray<OrchestrationV2DomainEvent>,
  type: "subagent.updated" | "node.updated" | "turn-item.updated" | "provider-turn.updated",
): ReadonlySet<string> {
  return new Set(emitted.flatMap((event) => (event.type === type ? [event.payload.id] : [])));
}

export const endOrphanedNativeSubagent = Effect.fn("subagentProjection.endOrphanedNativeSubagent")(
  function* <E>(input: {
    readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
    readonly subagentId: NodeId;
    readonly status: "completed" | "failed" | "interrupted" | "cancelled";
    readonly completedAt?: DateTime.Utc;
    readonly result?: string | null;
    readonly now: DateTime.Utc;
    readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly allocateEventId: () => Effect.Effect<EventId, E>;
  }) {
    const { now, status, subagentId, completedAt = now } = input;
    const subagent = input.projection.subagents.find((entry) => entry.id === subagentId);
    if (subagent?.origin !== "provider_native") return [];
    const node = input.projection.nodes.find((entry) => entry.id === subagentId);
    const item = input.projection.turnItems.find(
      (entry) => entry.type === "subagent" && entry.subagentId === subagentId,
    );
    const scope = {
      threadId: subagent.threadId,
      ...(subagent.runId === null ? {} : { runId: subagent.runId }),
      nodeId: subagentId,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
    };
    const events: Array<OrchestrationV2DomainEvent> = [];
    if (
      isOrchestrationV2WorkActive(subagent.status) &&
      !writtenIds(input.emitted, "subagent.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: {
          ...subagent,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    if (
      node !== undefined &&
      isOrchestrationV2WorkActive(node.status) &&
      !writtenIds(input.emitted, "node.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        payload: { ...node, status, completedAt },
      });
    }
    if (
      item !== undefined &&
      isOrchestrationV2WorkActive(item.status) &&
      !writtenIds(input.emitted, "turn-item.updated").has(item.id)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        payload: {
          ...item,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    return events;
  },
);

export const endRunlessRootTurns = Effect.fn("subagentProjection.endRunlessRootTurns")(function* <
  E,
>(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "nodes" | "providerTurns" | "turnItems"
  >;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly completedAt?: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
}) {
  const { now, status, completedAt = now } = input;
  const endedNodeIds = writtenIds(input.emitted, "node.updated");
  const endedItemIds = writtenIds(input.emitted, "turn-item.updated");
  const endedProviderTurnIds = writtenIds(input.emitted, "provider-turn.updated");
  const scope = {
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
    occurredAt: now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const node of input.projection.nodes) {
    if (
      node.kind !== "root_turn" ||
      node.runId !== null ||
      !isOrchestrationV2WorkActive(node.status)
    ) {
      continue;
    }
    if (!endedNodeIds.has(node.id)) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        nodeId: node.id,
        payload: { ...node, status, completedAt },
      });
    }
    for (const item of input.projection.turnItems) {
      if (
        item.nodeId !== node.id ||
        item.runId !== null ||
        !isOrchestrationV2WorkActive(item.status) ||
        endedItemIds.has(item.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        nodeId: node.id,
        payload: {
          ...item,
          status:
            status === "completed" &&
            (item.type === "command_execution" || item.type === "dynamic_tool")
              ? "failed"
              : status,
          completedAt,
          updatedAt: now,
          ...(item.type === "reasoning" || item.type === "assistant_message"
            ? { streaming: false }
            : {}),
        },
      });
    }
    for (const providerTurn of input.projection.providerTurns) {
      if (
        providerTurn.nodeId !== node.id ||
        providerTurn.runAttemptId !== null ||
        !isOrchestrationV2WorkActive(providerTurn.status) ||
        endedProviderTurnIds.has(providerTurn.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "provider-turn.updated",
        nodeId: node.id,
        payload: { ...providerTurn, status, completedAt },
      });
    }
  }
  return events;
});

type NativeSubagentRecords = Pick<
  OrchestrationV2ThreadProjection,
  "nodes" | "subagents" | "turnItems"
>;

/**
 * Ends a native subagent that died with its provider process: its record, its own thread's
 * runless root turn, and the subagents it started there, which a provider can record on that
 * thread rather than the parent's.
 */
export const endDeadNativeSubagent = Effect.fn("subagentProjection.endDeadNativeSubagent")(
  function* <E, ReadError, R>(input: {
    readonly projection: NativeSubagentRecords;
    readonly subagent: Pick<
      Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
      "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
    >;
    readonly status: "completed" | "failed" | "interrupted" | "cancelled";
    readonly now: DateTime.Utc;
    readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly allocateEventId: () => Effect.Effect<EventId, E>;
    /** The open runless records of a subagent's own thread, or null when the thread is gone. */
    readonly readChildThread: (
      threadId: ThreadId,
    ) => Effect.Effect<
      (NativeSubagentRecords & Pick<OrchestrationV2ThreadProjection, "providerTurns">) | null,
      ReadError,
      R
    >;
    /** Child threads already ended, shared across calls so each is ended once. */
    readonly endedChildThreadIds: Set<ThreadId>;
  }) {
    const events: Array<OrchestrationV2DomainEvent> = [];
    const dying = [{ projection: input.projection, subagent: input.subagent }];
    for (const { projection, subagent } of dying) {
      events.push(
        ...(yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.subagentId,
          status: input.status,
          now: input.now,
          emitted: [...input.emitted, ...events],
          allocateEventId: input.allocateEventId,
        })),
      );
      const childThreadId = subagent.childThreadId;
      if (
        subagent.origin !== "provider_native" ||
        childThreadId === null ||
        input.endedChildThreadIds.has(childThreadId)
      ) {
        continue;
      }
      input.endedChildThreadIds.add(childThreadId);
      const child = yield* input.readChildThread(childThreadId);
      if (child === null) continue;
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: childThreadId,
          providerInstanceId: subagent.providerInstanceId,
          projection: child,
          status: input.status,
          now: input.now,
          emitted: [...input.emitted, ...events],
          allocateEventId: input.allocateEventId,
        })),
      );
      for (const nested of child.turnItems) {
        if (nested.type === "subagent") dying.push({ projection: child, subagent: nested });
      }
      for (const nested of child.subagents) {
        if (nested.origin === "provider_native" && nested.runId === null) {
          dying.push({
            projection: child,
            subagent: {
              subagentId: nested.id,
              origin: nested.origin,
              childThreadId: nested.childThreadId,
              providerInstanceId: nested.providerInstanceId,
            },
          });
        }
      }
    }
    return events;
  },
);
