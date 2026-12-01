import {
  CommandId,
  MessageId,
  ProjectId,
  type ProviderSessionId,
  RunId,
  type ScheduledTaskId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  isListedThreadLineage,
  OrchestrationV2StopWorkflowError,
  type OrchestrationV2StopWorkflowInput,
  OrchestrationV2ForceStopThreadError,
  type OrchestrationV2ForceStopThreadInput,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Actor,
  type OrchestrationV2Command,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2Run,
  isOrchestrationV2WorkActive,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadTranscript,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  isOrchestrationV2TerminalRunStatus,
  type OrchestrationV2TerminalRunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderInstanceBackgroundAllowed,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import {
  delegatedTaskProgress,
  delegatedWorkPending,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  backgroundTaskHoldsCompletion,
  backgroundWorkHoldsCompletion,
  isRunningChildThread,
  taskResultUndelivered,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import { quietPastLimit } from "@t3tools/shared/orchestrationTiming";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { boundedCandidates, type DispatchRecorder, evidenceKey } from "./StopDecisionEvidence.ts";
import * as AccountRouting from "./AccountRouting.ts";
import * as AutoQuotaRouting from "./AutoQuotaRouting.ts";
import { excludesQuotaVendor } from "./chooseQuotaDestination.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { projectedRowEncodedBytes } from "./threadHistoryPaging.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { RESTRICTED_REVIEW_DRIVERS } from "../mcp/ReviewAssignmentRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import { turnItemDetailResult } from "./WireProjection.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";

export type ThreadManagementSendMode = "auto" | "queue" | "steer" | "restart";

export interface ThreadManagementProvenance {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export function withCreationProvenance(
  command: OrchestrationV2Command,
  provenance: ThreadManagementProvenance,
): OrchestrationV2ServerCommand {
  switch (command.type) {
    case "thread.create": {
      // Only the server stamps a link's origin, a launching chat, a cap bypass or a scope key, so a client cannot set one.
      const {
        linkOrigin: _linkOrigin,
        delegatedFrom: _delegatedFrom,
        launchedFrom: _launchedFrom,
        repoCapBypass: _repoCapBypass,
        scopeKey: _scopeKey,
        ...rest
      } = command;
      return { ...rest, ...provenance };
    }
    case "message.dispatch":
    case "thread.fork":
    case "thread.merge_back":
    case "delegated_task.request":
      return { ...command, ...provenance };
    // A person's rewrite makes the words theirs again, after an agent's edit too.
    case "queued-run.edit":
      return { ...command, editedBy: provenance };
    default:
      return command;
  }
}

function existingThreadIdsForCommand(
  command: OrchestrationV2ServerCommand,
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.create":
      return [];
    // Read-state commands only rewrite the thread payload's visited/unread
    // watermark and open stats; they never touch messages, so they do not need the imported
    // v1 transcript hydrated first. Visits fire on every thread-activity bump
    // while a thread is open, so keeping them off the import path matters.
    case "thread.visit":
    case "thread.mark-unread":
      return [];
    case "thread.fork":
      return [command.sourceThreadId];
    case "thread.merge_back":
      return command.sourceThreadId === command.targetThreadId
        ? [command.sourceThreadId]
        : [command.sourceThreadId, command.targetThreadId];
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.remote.attach-run":
    case "delegated_task.command.request":
    case "delegated_task.command.start":
    case "delegated_task.command.complete":
      return [command.parentThreadId];
    case "thread.created.record":
      return command.parentThreadId === command.targetThreadId
        ? [command.parentThreadId]
        : [command.parentThreadId, command.targetThreadId];
    default:
      return [command.threadId];
  }
}

export interface ThreadManagementSendInput {
  readonly demandId?: string | null;
  /** Serves this run's demand, resolved when the message is accepted (see the Orchestrator). */
  readonly demandSourceRunId?: RunId;
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly routingConstraints?: AccountRouting.AutoRoutingConstraints;
  readonly mode: ThreadManagementSendMode;
  /** Starts only while this stopped run is still the thread's latest (see the Orchestrator). */
  readonly manualContinuationOfRunId?: RunId;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export interface ThreadManagementSendResult {
  readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems"
  >;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> | null;
  readonly delivery: "started" | "queued" | "steered" | "restarted";
}

export interface ThreadManagementWaitInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly timeoutMs: number;
  /**
   * Also wait until the thread's own delegated work settles: an ended run
   * still owes the thread's answer while a child, a background task or a
   * completion delivery will wake it again, as a delegated task's result does.
   */
  readonly untilDelegatedWorkSettled?: boolean;
}

export interface ThreadManagementWaitResult {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run | null;
  readonly timedOut: boolean;
  /** With `untilDelegatedWorkSettled`, once settled: the run with the thread's final answer. */
  readonly resultRun?: OrchestrationV2Run;
}

/** Its own agent's settle or archive mid-turn applies when the turn ends. */
export interface ThreadManagementOrganizeInput {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly action: "settle" | "archive";
  readonly byOwnAgent: boolean;
}

/** Child chats that still work after their parent was settled or archived. */
export interface ThreadManagementRunningChildren {
  readonly count: number;
  readonly children: ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>;
  readonly message: string;
}

export type ThreadManagementOrganizeResult = (
  | { readonly sequence: number }
  | { readonly settlesWhenTurnEnds: true }
  | { readonly archivesWhenTurnEnds: true }
) & { readonly runningChildren?: ThreadManagementRunningChildren };

/**
 * The parent's running children, minus those its own run waits on ("Waiting on N" covers them),
 * as the client's running-children index lists them.
 */
function runningChildrenOfParent(
  parent: OrchestrationV2ThreadShell | undefined,
  children: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const held = new Set<ThreadId>();
  for (const task of parent?.pendingBackgroundTasks ?? []) {
    if (task.kind === "subagent" && task.childThreadId !== undefined) {
      if (backgroundTaskHoldsCompletion(task)) held.add(task.childThreadId);
    }
  }
  return children.filter((thread) => !held.has(thread.id) && isRunningChildThread(thread));
}

function runningChildrenWarning(
  action: "settle" | "archive",
  deferred: boolean,
  children: ReadonlyArray<OrchestrationV2ThreadShell>,
): ThreadManagementRunningChildren | undefined {
  if (children.length === 0) return undefined;
  const count = children.length;
  const chats = count === 1 ? "1 child chat is" : `${count} child chats are`;
  const outcome = deferred
    ? `Will ${action} when this turn ends`
    : action === "settle"
      ? "Settled"
      : "Archived";
  return {
    count,
    children: children.map((child) => ({ threadId: child.id, title: child.title })),
    message: `${outcome}, but ${chats} still running and will keep running. If their work is no longer wanted, stop each with t3_thread_interrupt (its threadId, stop: true), or task_cancel for a delegate whose taskId you hold.`,
  };
}

export interface ThreadManagementInterruptInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly reason?: string;
}

export type ThreadManagementInterruptResult =
  | {
      readonly type: "interrupt_requested";
      readonly run: OrchestrationV2Run;
      readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
    }
  | { readonly type: "no_active_run" }
  | {
      readonly type: "already_terminal";
      readonly run: OrchestrationV2Run & { readonly status: OrchestrationV2TerminalRunStatus };
    };

export class ThreadManagementThreadNotFoundError extends Schema.TaggedError<ThreadManagementThreadNotFoundError>()(
  "ThreadManagementThreadNotFoundError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found in project ${this.projectId}.`;
  }
}

export class ThreadTranscriptTooLargeError extends Schema.TaggedError<ThreadTranscriptTooLargeError>()(
  "ThreadTranscriptTooLargeError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread transcript exceeds the file attachment limit.";
  }
}

export class ThreadManagementRunNotFoundError extends Schema.TaggedError<ThreadManagementRunNotFoundError>()(
  "ThreadManagementRunNotFoundError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} does not belong to thread ${this.threadId}.`;
  }
}

export class ThreadManagementThreadArchivedError extends Schema.TaggedError<ThreadManagementThreadArchivedError>()(
  "ThreadManagementThreadArchivedError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} is archived and cannot receive messages.`;
  }
}

export class ThreadManagementNoSteerableRunError extends Schema.TaggedError<ThreadManagementNoSteerableRunError>()(
  "ThreadManagementNoSteerableRunError",
  {
    threadId: ThreadId,
    mode: Schema.Literals(["steer", "restart"]),
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} has no running turn that can be ${this.mode === "steer" ? "steered" : "restarted"}.`;
  }
}

export class ThreadManagementThreadNotInterruptibleError extends Schema.TaggedError<ThreadManagementThreadNotInterruptibleError>()(
  "ThreadManagementThreadNotInterruptibleError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} is not currently interruptible.`;
  }
}

export class ThreadManagementProjectionLoadError extends Schema.TaggedError<ThreadManagementProjectionLoadError>()(
  "ThreadManagementProjectionLoadError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Unable to load thread ${this.threadId} in project ${this.projectId}.`;
  }
}

export class ThreadManagementProjectThreadsListError extends Schema.TaggedError<ThreadManagementProjectThreadsListError>()(
  "ThreadManagementProjectThreadsListError",
  {
    projectId: Schema.optional(ProjectId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.projectId === undefined
      ? "Unable to list threads."
      : `Unable to list threads in project ${this.projectId}.`;
  }
}

export class ThreadManagementDurableRunProjectionError extends Schema.TaggedError<ThreadManagementDurableRunProjectionError>()(
  "ThreadManagementDurableRunProjectionError",
  {
    threadId: ThreadId,
    messageId: MessageId,
  },
) {
  override get message(): string {
    return `Message ${this.messageId} was accepted on thread ${this.threadId} without a durable run projection.`;
  }
}

export class ThreadManagementProviderInstanceDisabledError extends Schema.TaggedError<ThreadManagementProviderInstanceDisabledError>()(
  "ThreadManagementProviderInstanceDisabledError",
  {
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
    reason: Schema.optionalKey(Schema.Literals(["disabled", "background_disallowed"])),
  },
) {
  override get message(): string {
    return this.reason === "background_disallowed"
      ? `Provider instance "${this.instanceId}" is reserved for interactive chats only (background runs disabled).`
      : `Provider instance "${this.instanceId}" is disabled for project ${this.projectId}.`;
  }
}

export const ThreadManagementError = Schema.Union([
  ThreadManagementThreadNotFoundError,
  ThreadManagementRunNotFoundError,
  ThreadManagementThreadArchivedError,
  ThreadManagementNoSteerableRunError,
  ThreadManagementThreadNotInterruptibleError,
  ThreadManagementProjectionLoadError,
  ThreadManagementProjectThreadsListError,
  ThreadManagementDurableRunProjectionError,
  ThreadManagementProviderInstanceDisabledError,
]);
export type ThreadManagementError = typeof ThreadManagementError.Type;

type ThreadManagementFailure = ThreadManagementError | Orchestrator.OrchestratorV2Error;

export interface ThreadManagementServiceShape {
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly ensureLegacyTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<void, LegacyV1ThreadImporter.LegacyV1ThreadImportError>;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
    recorder?: DispatchRecorder,
    requestedAtMs?: number,
  ) => Effect.Effect<
    Orchestrator.OrchestratorV2DispatchResult,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadHistoryPage: Orchestrator.OrchestratorV2["Service"]["getThreadHistoryPage"];
  readonly getTimelinePage: Orchestrator.OrchestratorV2["Service"]["getTimelinePage"];
  readonly getMessageCount: Orchestrator.OrchestratorV2["Service"]["getMessageCount"];
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2GetTurnItemResult, Orchestrator.OrchestratorV2Error>;
  readonly getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"];
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, Orchestrator.OrchestratorV2Error>;
  readonly getCheckpointContext: Orchestrator.OrchestratorV2["Service"]["getCheckpointContext"];
  readonly getThreadSnapshot: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshot"];
  readonly getThreadTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<
    OrchestrationV2ThreadTranscript,
    Orchestrator.OrchestratorV2Error | ThreadTranscriptTooLargeError,
    ServerEnvironment.ServerEnvironmentIdentity
  >;
  readonly getThreadSnapshotWindow: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshotWindow"];
  readonly getProjectThreadRecords: <K extends ProjectionRecordField>(
    input: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<
    ProjectionRecords<K>,
    ThreadManagementProjectionLoadError | ThreadManagementThreadNotFoundError
  >;
  readonly getShellSnapshot: (
    options?: Pick<
      ShellSnapshotOptions,
      "location" | "projectId" | "unsettledOnly" | "worktreePath" | "scopeKey" | "threadIds"
    >,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: Orchestrator.OrchestratorV2["Service"]["listActiveSubagentThreadIds"];
  readonly countThreads: Orchestrator.OrchestratorV2["Service"]["countThreads"];
  readonly listActiveShellIndex: Orchestrator.OrchestratorV2["Service"]["listActiveShellIndex"];
  readonly listOlderSettledThreads: Orchestrator.OrchestratorV2["Service"]["listOlderSettledThreads"];
  readonly readShellSnapshot: (
    options?: Pick<ShellSnapshotOptions, "location" | "familyOf" | "worktreePath" | "threadIds">,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>,
    Orchestrator.OrchestratorV2Error
  >;
  readonly getThreadShell: Orchestrator.OrchestratorV2["Service"]["getThreadShell"];
  /** Omit `projectId` to list every project's threads. Side chats are never listed. */
  readonly listProjectThreads: (input: {
    readonly projectId?: ProjectId | undefined;
    readonly includeSubagents: boolean;
    /** Active threads unless `archive`. */
    readonly location?: "active" | "archive" | undefined;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2ThreadShell>, ThreadManagementError>;
  readonly sendToThread: (
    input: ThreadManagementSendInput,
  ) => Effect.Effect<ThreadManagementSendResult, ThreadManagementFailure>;
  readonly previewQuotaRoute?: AutoQuotaRouting.AutoQuotaRouting["Service"]["availability"];
  readonly assertProviderInstanceEnabled: (input: {
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly instanceId: ProviderInstanceId;
    readonly background?: boolean | undefined;
  }) => Effect.Effect<void, ThreadManagementProviderInstanceDisabledError>;
  readonly isProviderInstanceEnabledForProject: (input: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean>;
  /** Receipt replays start no work; skip enablement checks with the same command id so settings cannot reject accepted retries. */
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly acceptedCommandSequence: (
    commandId: CommandId,
  ) => Effect.Effect<number | undefined, Orchestrator.OrchestratorDispatchError>;
  readonly waitForThread: (
    input: ThreadManagementWaitInput,
  ) => Effect.Effect<ThreadManagementWaitResult, ThreadManagementError>;
  /** Waits for the agent's run, and any notification or delegated result runs that follow it, to
   * end before settling or archiving its thread and stopping the session. Other endings or refusals
   * leave the thread active. */
  readonly organizeAfterRun: (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly action: "settle" | "archive";
    readonly waitingOnRunId?: RunId | undefined;
  }) => Effect.Effect<void, ThreadManagementFailure>;
  /** Settles or archives at once, or at its own agent's turn end; reports children still running. */
  readonly organizeThread: (
    input: ThreadManagementOrganizeInput,
  ) => Effect.Effect<
    ThreadManagementOrganizeResult,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly interruptThread: (
    input: ThreadManagementInterruptInput,
  ) => Effect.Effect<ThreadManagementInterruptResult, ThreadManagementFailure>;
  readonly stopWorkflow: (
    input: OrchestrationV2StopWorkflowInput,
  ) => Effect.Effect<void, OrchestrationV2StopWorkflowError>;
  /**
   * Kills the thread's agent for a provider that no longer responds, then ends
   * its turn as interrupted. Never kills a process other working threads share.
   */
  readonly forceStopThread: (
    input: OrchestrationV2ForceStopThreadInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestrationV2ForceStopThreadError>;
  readonly stopDelegatedTasks: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly reason?: string | undefined;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadEventSequence: Orchestrator.OrchestratorV2["Service"]["getThreadEventSequence"];
  readonly recoverDelegatedTask: Orchestrator.OrchestratorV2["Service"]["recoverDelegatedTask"];
  readonly delegatedTaskResultPending: Orchestrator.OrchestratorV2["Service"]["delegatedTaskResultPending"];
  readonly restartContinuationPending: Orchestrator.OrchestratorV2["Service"]["restartContinuationPending"];
  readonly streamStoredEvents: Orchestrator.OrchestratorV2["Service"]["streamStoredEvents"];
  readonly streamStoredEventsFrom: Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"];
  readonly streamDomainEvents: Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"];
}

export class ThreadManagementService extends Context.Service<
  ThreadManagementService,
  ThreadManagementServiceShape
>()("t3/orchestration-v2/ThreadManagementService") {}

export function isActiveRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
  );
}

export function latestRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

/**
 * A chat works while any of its runs is unfinished, a task it delegated or its own background work
 * still runs, or a run a server restart cut waits for its continuation. A later run that ended,
 * such as a queued one someone cancelled, does not hide it.
 */
export function threadStillWorking(
  threadManagement: Pick<ThreadManagementServiceShape, "restartContinuationPending">,
  records: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents" | "providerThreads">,
): Effect.Effect<boolean> {
  const { runs } = records;
  if (
    runs.some((run) => !isOrchestrationV2TerminalRunStatus(run.status)) ||
    delegatedWorkPending(records)
  ) {
    return Effect.succeed(true);
  }
  const continued = new Set(runs.flatMap((run) => run.restartContinuationOfRunId ?? []));
  return Effect.forEach(
    runs.filter((run) => run.status !== "completed" && !continued.has(run.id)),
    threadManagement.restartContinuationPending,
  ).pipe(Effect.map((pending) => pending.includes(true)));
}

const HOUR_MS = 60 * 60 * 1000;
// Above the longest quiet stretch real turns of each provider had while still working: Claude's
// subagents and MCP waits went 81 minutes without an event, Codex's provider retries 244.
const STALLED_TURN_QUIET_MS: Readonly<Record<string, number>> = {
  claudeAgent: 2 * HOUR_MS,
  codex: 5 * HOUR_MS,
};
const DEFAULT_STALLED_TURN_QUIET_MS = 5 * HOUR_MS;
const stalledTurnQuietMs = (driver: string | undefined) =>
  (driver === undefined ? undefined : STALLED_TURN_QUIET_MS[driver]) ??
  DEFAULT_STALLED_TURN_QUIET_MS;

const openTasks = (projection: Pick<OrchestrationV2ThreadProjection, "subagents">) =>
  projection.subagents.filter((task) => isOrchestrationV2WorkActive(task.status));

/**
 * For a chat that still works: whether nothing has happened in it, nor in the delegated work it
 * waits on, for longer than their providers' turns ever go quiet. A pending approval or question
 * counts as nothing. Work on another machine, or a command, leaves no trace here while it runs.
 */
export const stalledWork = Effect.fnUntraced(function* (
  threadManagement: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerThreads" | "subagents"
  >,
  now: DateTime.DateTime,
) {
  const run = projection.runs.find((candidate) =>
    ["preparing", "starting", "running", "waiting"].includes(candidate.status),
  );
  const providerThreadId = run?.providerThreadId ?? projection.thread.activeProviderThreadId;
  let limitMs = stalledTurnQuietMs(
    projection.providerThreads.find((providerThread) => providerThread.id === providerThreadId)
      ?.driver,
  );
  let lastActivity = projection.thread.updatedAt;
  const seen = new Set<ThreadId>([projection.thread.id]);
  let open = openTasks(projection);
  // Stop has something to end: a turn, the chat's tasks or its background work.
  const stoppable =
    run !== undefined ||
    open.length > 0 ||
    projection.providerThreads.some((providerThread) =>
      backgroundWorkHoldsCompletion(providerThread.pendingBackgroundTasks ?? []),
    );
  while (open.length > 0) {
    const children: Array<ThreadId> = [];
    for (const task of open) {
      if (task.remoteChild !== undefined || task.command !== undefined) return undefined;
      limitMs = Math.max(limitMs, stalledTurnQuietMs(task.driver));
      if (task.childThreadId !== null && !seen.has(task.childThreadId)) {
        seen.add(task.childThreadId);
        children.push(task.childThreadId);
      }
    }
    open = [];
    for (const childThreadId of children) {
      const child = yield* threadManagement.getThreadRecords(childThreadId, ["subagents"]);
      lastActivity = DateTime.max(lastActivity, child.thread.updatedAt);
      open.push(...openTasks(child));
    }
  }
  const quietMs = quietPastLimit({
    lastEventAt: DateTime.toEpochMillis(lastActivity),
    now: DateTime.toEpochMillis(now),
    limitMs,
  });
  return quietMs === null ? undefined : { quietMs, since: lastActivity, stoppable };
});

function latestRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

export function latestActiveRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(isActiveRun)
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestSteerableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(
      (run) =>
        run.status === "running" &&
        run.activeAttemptId !== null &&
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
        ),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

const SETTLE_AFTER_RUN_WAIT_MS = 24 * 60 * 60 * 1_000;
const TASK_RESULT_DELIVERY_POLL = Duration.seconds(1);
const FORCE_STOP_REASON = "Force stopped by user";
const FORCE_STOP_RELEASE_WAIT = "10 seconds";
const isForceStopThreadError = Schema.is(OrchestrationV2ForceStopThreadError);

const make = Effect.gen(function* () {
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const layerScope = yield* Effect.scope;
  const agentScope = yield* AgentScope;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  // Optional so test runtimes without provider state keep every selection as sent.
  const accountRouting = yield* Effect.serviceOption(AccountRouting.AccountRouting);
  const quotaRouting = Option.getOrUndefined(
    yield* Effect.serviceOption(AutoQuotaRouting.AutoQuotaRouting),
  );

  const assertProviderInstanceEnabled: ThreadManagementServiceShape["assertProviderInstanceEnabled"] =
    (input) =>
      receipts.getByCommandId(input.commandId).pipe(
        Effect.orElseSucceed(() => Option.none()),
        Effect.flatMap((receipt) =>
          Option.isSome(receipt)
            ? Effect.void
            : serverSettings.getSettings.pipe(
                Effect.orDie,
                Effect.flatMap((current) => {
                  if (
                    !resolveProjectProviderInstanceEnabled(
                      current,
                      input.projectId,
                      input.instanceId,
                    )
                  ) {
                    return new ThreadManagementProviderInstanceDisabledError({
                      projectId: input.projectId,
                      instanceId: input.instanceId,
                    });
                  }
                  if (
                    input.background === true &&
                    !isProviderInstanceBackgroundAllowed(current, input.instanceId)
                  ) {
                    return new ThreadManagementProviderInstanceDisabledError({
                      projectId: input.projectId,
                      instanceId: input.instanceId,
                      reason: "background_disallowed",
                    });
                  }
                  return Effect.void;
                }),
              ),
        ),
      );

  const isProviderInstanceEnabledForProject: ThreadManagementServiceShape["isProviderInstanceEnabledForProject"] =
    (input) =>
      serverSettings.getSettings.pipe(
        Effect.orDie,
        Effect.map((current) =>
          resolveProjectProviderInstanceEnabled(current, input.projectId, input.instanceId),
        ),
      );

  const readReceipt = (commandId: CommandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorDispatchError({
            commandId,
            commandType: "receipt.read",
            cause,
          }),
      ),
    );

  const hasReceipt: ThreadManagementServiceShape["hasReceipt"] = (commandId) =>
    readReceipt(commandId).pipe(
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );

  const acceptedCommandSequence: ThreadManagementServiceShape["acceptedCommandSequence"] = (
    commandId,
  ) =>
    readReceipt(commandId).pipe(
      Effect.map((receipt) =>
        Option.isSome(receipt) && receipt.value.status === "accepted"
          ? receipt.value.resultSequence
          : undefined,
      ),
    );

  const ensureLegacyTranscript = Effect.fn(
    "orchestrationV2.threadManagement.ensureLegacyTranscript",
  )(function* (threadId: ThreadId) {
    yield* legacyImporter.ensureTranscript(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to hydrate migrated v1 thread transcript", {
          threadId,
          cause,
        }),
      ),
    );
  });

  const ensureProjectionTranscript = (threadId: ThreadId) =>
    ensureLegacyTranscript(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorProjectionError({
            threadId,
            cause,
          }),
      ),
    );

  const ensureCommandTranscripts = Effect.fn(
    "orchestrationV2.threadManagement.ensureCommandTranscripts",
  )(function* (command: OrchestrationV2ServerCommand) {
    yield* Effect.forEach(
      existingThreadIdsForCommand(command),
      (threadId) => ensureLegacyTranscript(threadId),
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
  });

  const getThreadProjection: ThreadManagementServiceShape["getThreadProjection"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadProjection(threadId)),
    );

  const getCheckpointContext: ThreadManagementServiceShape["getCheckpointContext"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getCheckpointContext(threadId)),
    );

  const getThreadSnapshot: ThreadManagementServiceShape["getThreadSnapshot"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshot(threadId)),
    );
  const getThreadTranscript = Effect.fn("orchestrationV2.threadManagement.getThreadTranscript")(
    function* (threadId: ThreadId) {
      const { projection } = yield* getThreadSnapshot(threadId);
      const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      const transcript = {
        threadId: projection.thread.id,
        title: projection.thread.title,
        updatedAt: projection.updatedAt,
        items: projection.visibleTurnItems,
      };
      let sizeBytes = Buffer.byteLength(
        threadTranscriptHeader(yield* environment.getEnvironmentId, transcript),
        "utf8",
      );
      if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return yield* new ThreadTranscriptTooLargeError({ threadId });
      }
      for (const row of transcript.items) {
        sizeBytes += projectedRowEncodedBytes(row) + 1;
        if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          return yield* new ThreadTranscriptTooLargeError({ threadId });
        }
      }
      return transcript;
    },
  );
  const getThreadSnapshotWindow: ThreadManagementServiceShape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshotWindow(threadId, options)),
    );

  const isBackgroundMessageDispatch = (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    thread: Pick<OrchestrationV2ThreadShell, "delegatedFrom" | "lineage">,
  ): boolean =>
    command.scheduledTaskId !== undefined ||
    thread.delegatedFrom !== undefined ||
    thread.lineage?.relationshipToParent === "subagent" ||
    command.demandSourceRunId !== undefined ||
    (command.createdBy === "agent" && command.creationSource !== "provider");

  const assertDispatchTargetEnabled = (command: OrchestrationV2ServerCommand) => {
    switch (command.type) {
      case "message.dispatch":
        return orchestrator.getThreadRecords(command.threadId, []).pipe(
          Effect.flatMap((projection) =>
            assertProviderInstanceEnabled({
              projectId: projection.thread.projectId,
              commandId: command.commandId,
              instanceId: (command.modelSelection ?? projection.thread.modelSelection).instanceId,
              background: isBackgroundMessageDispatch(command, projection.thread),
            }),
          ),
        );
      case "delegated_task.request":
        return orchestrator.getThreadRecords(command.parentThreadId, []).pipe(
          Effect.flatMap((parent) =>
            assertProviderInstanceEnabled({
              // A task in another project's worktree runs on that project's accounts.
              projectId: command.projectId ?? parent.thread.projectId,
              commandId: command.commandId,
              instanceId: command.modelSelection.instanceId,
              background: true,
            }),
          ),
        );
      case "prepared-run.release":
      case "prepared-run.retry":
        return orchestrator
          .getThreadRecords(command.threadId, ["runs", "messages"], { runIds: [command.runId] })
          .pipe(
            Effect.flatMap((projection) => {
              const run = projection.runs.find((candidate) => candidate.id === command.runId);
              if (run === undefined) return Effect.void;
              const message = projection.messages.find(
                (candidate) => candidate.id === run.userMessageId,
              );
              const background =
                projection.thread.delegatedFrom !== undefined ||
                projection.thread.lineage?.relationshipToParent === "subagent" ||
                run.delegatedTaskId !== undefined ||
                message?.scheduledTaskId !== undefined ||
                (message?.createdBy === "agent" && message.creationSource !== "provider");
              return assertProviderInstanceEnabled({
                projectId: projection.thread.projectId,
                commandId: command.commandId,
                instanceId: run.providerInstanceId,
                background,
              });
            }),
          );
      default:
        return Effect.void;
    }
  };

  /** Routes the first turn or an Auto turn before anything checks its target. */
  const routeDispatchAccount = (
    command: OrchestrationV2ServerCommand,
    requestedAtMs: number,
    observe?: AccountRouting.ObserveAccount,
  ): Effect.Effect<OrchestrationV2ServerCommand, Orchestrator.OrchestratorV2Error> => {
    if (
      Option.isNone(accountRouting) ||
      (command.type !== "message.dispatch" && command.type !== "delegated_task.request") ||
      (command.crossProviderFailoverFrom !== undefined &&
        command.requestedModelSelection?.autoAccount !== true) ||
      command.usageLimitMove !== undefined
    ) {
      return Effect.succeed(command);
    }
    const routing = accountRouting.value;
    const route = Effect.fn("ThreadManagementService.routeDispatchAccount")(function* (input: {
      readonly threadId: ThreadId;
      readonly selection: ModelSelection | undefined;
      /** A delegated task's thread does not exist yet, so it starts like a new thread. */
      readonly newThread: boolean;
      /** Where the turn runs when not in `threadId`'s project: a task in another project's worktree. */
      readonly projectId?: ProjectId | undefined;
      readonly scheduled: boolean;
      readonly background: boolean;
      readonly requestPrompt?: AccountRouting.AutoRequestPrompt | undefined;
      readonly routingConstraints?: AccountRouting.AutoRoutingConstraints | undefined;
      readonly preservePreviousSelection?: boolean | undefined;
      readonly steersActiveRun?: boolean | undefined;
    }) {
      const thread = yield* orchestrator.getThreadShell(input.threadId);
      if (thread === null) return command;
      const started = !input.newThread && thread.latestRunId !== null;
      // Auto is one pick, so a started Auto thread runs where its own Auto routing settled. An
      // older Auto pick from a composer cannot pull it back to a provider it left for usage.
      const selection =
        input.selection === undefined ||
        (started &&
          input.selection.autoAccount === true &&
          thread.modelSelection.autoAccount === true)
          ? thread.modelSelection
          : input.selection;
      const background =
        input.background ||
        thread.delegatedFrom !== undefined ||
        thread.lineage?.relationshipToParent === "subagent";
      const requested = command.requestedModelSelection ?? selection;
      const projectId = input.projectId ?? thread.projectId;
      const strategy =
        command.type === "delegated_task.request" ? command.workspaceStrategy : undefined;
      const cwd =
        strategy?.type === "existing_worktree"
          ? strategy.worktreePath
          : projectId === thread.projectId && !strategy
            ? thread.worktreePath
            : null;
      const runtimeMode =
        command.type === "delegated_task.request" ? command.runtimeMode : thread.runtimeMode;
      const binding = selection.quotaAwareAuto ? selection.quotaBinding : undefined;
      const destination: AutoQuotaRouting.QuotaDestinationRequest = {
        requestId: command.commandId,
        requestedAtMs,
        projectId,
        requesterThreadId: input.threadId,
        runtimeMode,
        ...(background ? { background: true } : {}),
        ...(requested.options === undefined ? {} : { requiredOptions: requested.options }),
        ...(input.routingConstraints === undefined
          ? {}
          : { routingConstraints: input.routingConstraints }),
        ...(cwd === null ? {} : { cwd }),
        ...(command.type !== "delegated_task.request"
          ? {}
          : {
              ...(command.role === undefined ? {} : { role: command.role }),
              ...(command.role === "review"
                ? {
                    reviewOfInstanceId: (thread.latestRunModelSelection ?? thread.modelSelection)
                      .instanceId,
                  }
                : {}),
              ...(command.workflowParticipation === undefined
                ? {}
                : {
                    workflow: command.workflowParticipation,
                    declarationTaskId:
                      command.workflowParticipation.declaredBy ??
                      derive.delegatedTaskNode({ commandId: command.commandId }),
                  }),
            }),
        ...(binding
          ? {
              linkedSeat: AutoQuotaRouting.acceptedLinkedSeat(binding, selection),
              ...(binding.role ? { role: binding.role } : {}),
            }
          : {}),
        workClass:
          binding || input.newThread ? "delegated" : input.scheduled ? "scheduled" : "interactive",
        accepts: (provider, profile) =>
          (!binding ||
            (provider.driver === binding.driver && modelSelectionsEqual(selection, profile))) &&
          (command.type !== "delegated_task.request" ||
            command.reviewAssignment === undefined ||
            RESTRICTED_REVIEW_DRIVERS.has(provider.driver)) &&
          (!provider.supportedRuntimeModes?.length ||
            provider.supportedRuntimeModes.includes(runtimeMode)),
      };
      if (selection.quotaAwareAuto === true) {
        if (!quotaRouting || (yield* hasReceipt(command.commandId))) return command;
        if (
          !input.newThread &&
          (thread.activeProviderThreadId !== null || thread.latestRunId !== null)
        ) {
          const owner = thread.modelSelection.quotaAwareAuto
            ? (thread.latestRunModelSelection ?? thread.modelSelection)
            : thread.modelSelection;
          return owner.quotaAwareAuto === true ? command : { ...command, modelSelection: owner };
        }
        const autoRoute = yield* quotaRouting.select(destination).pipe(
          Effect.tapError((cause) =>
            cause instanceof AutoQuotaRouting.QuotaRouteUnavailable
              ? Effect.void
              : Effect.logWarning("Auto routing could not read the destination state", cause),
          ),
          Effect.mapError(
            (cause) =>
              new Orchestrator.OrchestratorAutoRouteUnavailableError({
                commandId: command.commandId,
                detail:
                  cause instanceof AutoQuotaRouting.QuotaRouteUnavailable
                    ? cause.message
                    : "Auto could not verify the destination state. Try again.",
              }),
          ),
        );
        if (
          binding &&
          (autoRoute.entitlement === null ||
            binding.driver !== autoRoute.driver ||
            !modelSelectionsEqual(selection, autoRoute.selection) ||
            AutoQuotaRouting.linkedQuotaProof(projectId, input.threadId, autoRoute) !==
              binding.proof)
        )
          return yield* new Orchestrator.OrchestratorAutoRouteUnavailableError({
            commandId: command.commandId,
            detail: "The accepted linked Auto profile no longer has the same verified allowance.",
          });
        return {
          ...command,
          modelSelection: autoRoute.selection,
          ...(excludesQuotaVendor(
            input.routingConstraints,
            autoRoute.driver,
            autoRoute.selection.model,
          )
            ? { degradedReason: "no-dissimilar-provider-available" as const }
            : {}),
          autoRoute: binding ? { ...autoRoute, linkedBinding: binding } : autoRoute,
        };
      }
      const fresh =
        !input.newThread &&
        thread.delegatedFrom === undefined &&
        thread.latestRunId === null &&
        thread.activeProviderThreadId === null;
      const shadow = (chosen: ModelSelection) =>
        quotaRouting && requested.autoAccount === true && (fresh || input.newThread)
          ? quotaRouting.shadow(destination, chosen)
          : Effect.void;
      const checkLaunch = fresh && command.launchAlreadyRouted !== true;
      // A retried command keeps the account its first attempt chose.
      if (yield* hasReceipt(command.commandId)) return command;
      if (command.crossProviderFailoverFrom !== undefined) {
        yield* shadow(selection);
        return command;
      }
      if (checkLaunch) {
        const launch = yield* routing.failoverLaunch({
          selection,
          projectId,
          scheduled: input.scheduled,
          ...(background && !input.scheduled ? { background: true } : {}),
          discoverMcpSignIns: false,
          // The thread itself, or the parent a delegated task is for.
          requesterThreadId: input.threadId,
          ...(selection.autoAccount === true && input.requestPrompt !== undefined
            ? { requestPrompt: input.requestPrompt }
            : {}),
          ...(selection.autoAccount === true && input.routingConstraints !== undefined
            ? { routingConstraints: input.routingConstraints }
            : {}),
        });
        if (launch.failover?.reason === "usageLimit") {
          yield* shadow(launch.selection);
          const from = launch.failover.crossProviderFrom;
          return {
            ...command,
            modelSelection: launch.selection,
            ...(launch.degradedReason === undefined
              ? {}
              : { degradedReason: launch.degradedReason }),
            ...(from === undefined
              ? {}
              : {
                  crossProviderFailoverFrom: from,
                  ...(input.selection === undefined
                    ? {}
                    : { requestedModelSelection: input.selection }),
                }),
          };
        }
      }
      let previousSelection = started ? thread.modelSelection : undefined;
      const readsQueue =
        started &&
        input.steersActiveRun !== true &&
        (thread.activeRunId != null || thread.queueHeld === true);
      const records =
        readsQueue || (!input.newThread && thread.activeProviderThreadId !== null)
          ? yield* orchestrator
              .getThreadRecords(
                input.threadId,
                readsQueue ? ["providerThreads", "runs"] : ["providerThreads"],
              )
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const activeProviderThread = records?.providerThreads?.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      if (readsQueue) {
        const latestQueued = records?.runs
          ?.filter((run) => run.status === "queued")
          .toSorted(
            (left, right) =>
              (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
              left.ordinal - right.ordinal,
          )
          .at(-1);
        if (latestQueued !== undefined) {
          previousSelection = latestQueued.modelSelection;
        }
      }
      const routeInput = {
        ...(observe && { observe }),
        selection,
        projectId,
        // A thread that never ran starts on the highest account in the order.
        currentInstanceId:
          input.newThread || thread.activeProviderThreadId === null
            ? null
            : thread.providerInstanceId,
        started,
        ...(activeProviderThread?.nativeMetadata?.claudeThinkingInstanceId !== undefined &&
        activeProviderThread.providerInstanceId === thread.providerInstanceId
          ? { currentHoldsThinking: true }
          : {}),
        scheduled: input.scheduled,
        ...(background && !input.scheduled ? { background: true } : {}),
        requesterThreadId: input.threadId,
        ...(previousSelection !== undefined ? { previousSelection } : {}),
        ...(input.preservePreviousSelection === true ? { preservePreviousSelection: true } : {}),
        ...(input.requestPrompt !== undefined ? { requestPrompt: input.requestPrompt } : {}),
        ...(input.routingConstraints !== undefined
          ? { routingConstraints: input.routingConstraints }
          : {}),
      };
      const routeResult =
        input.routingConstraints !== undefined && routing.routeWithDetails
          ? yield* routing.routeWithDetails(routeInput)
          : yield* routing.route(routeInput);
      const routed = routeResult.selection;
      const degradedReason = routeResult.degradedReason ?? command.degradedReason;
      yield* shadow(routed);
      if (routeResult.move !== null) {
        return {
          ...command,
          modelSelection: routed,
          ...(degradedReason === undefined ? {} : { degradedReason }),
          usageLimitMove: {
            from: routeResult.move.from,
            expectedSourceSelection: thread.modelSelection,
            notice: routeResult.move.notice,
          },
        };
      }
      // A recorded continuation pins the account it was routed to, so the evidence names where it ran.
      if (
        routed === (input.selection ?? selection) &&
        !(observe && input.selection === undefined) &&
        degradedReason === command.degradedReason
      ) {
        return command;
      }
      return {
        ...command,
        modelSelection: routed,
        ...(degradedReason === undefined ? {} : { degradedReason }),
      };
    });
    switch (command.type) {
      case "message.dispatch": {
        // A buffered wake is a turn the provider already started in its live session; another
        // account would restart that session and find nothing to drain. A limit fails over instead.
        if (command.createdBy === "agent" && command.creationSource === "provider") {
          return Effect.succeed(command);
        }
        const isServerContinuationOrWake =
          command.restartContinuationOfRunId !== undefined ||
          command.usageLimitContinuationOfRunId !== undefined ||
          command.automaticContinuationOfRunId !== undefined ||
          (command.creationSource === "server" && command.scheduledTaskId === undefined);
        return route({
          threadId: command.threadId,
          selection: command.modelSelection,
          newThread: false,
          scheduled: command.scheduledTaskId !== undefined,
          background:
            command.scheduledTaskId !== undefined ||
            command.demandSourceRunId !== undefined ||
            command.createdBy === "agent",
          steersActiveRun:
            command.dispatchMode.type === "steer_active" ||
            command.dispatchMode.type === "restart_active" ||
            (command.dispatchMode.type === "start_immediately" &&
              (command.deliveryIntent === "steer" || command.deliveryIntent === "restart")),
          ...(command.routingConstraints === undefined
            ? {}
            : { routingConstraints: command.routingConstraints }),
          ...(isServerContinuationOrWake
            ? { preservePreviousSelection: true }
            : {
                requestPrompt: {
                  text: command.text,
                  attachmentCount: command.attachments.length,
                },
              }),
        });
      }
      case "delegated_task.request":
        return route({
          threadId: command.parentThreadId,
          selection: command.modelSelection,
          newThread: true,
          projectId: command.projectId,
          scheduled: false,
          background: true,
          ...(command.routingConstraints === undefined
            ? {}
            : { routingConstraints: command.routingConstraints }),
          ...(command.modelSelection.autoAccount === true
            ? {
                requestPrompt: {
                  text: command.task,
                },
              }
            : {}),
        });
    }
  };

  // An agent's message to another thread is part of the work its own active run serves. Its own
  // thread keeps the steering rules for its own messages, and an unknown owner stays unattributed.
  const withSenderDemand = (
    sent: OrchestrationV2ServerCommand,
  ): Effect.Effect<OrchestrationV2ServerCommand> =>
    sent.type !== "message.dispatch" ||
    sent.demandId !== undefined ||
    sent.createdBy !== "agent" ||
    sent.senderThreadId === undefined ||
    sent.senderThreadId === sent.threadId
      ? Effect.succeed(sent)
      : orchestrator.getThreadRecords(sent.senderThreadId, ["runs"]).pipe(
          Effect.map((sender) => {
            const demandId = latestActiveRun(sender)?.demandId;
            return demandId == null ? sent : { ...sent, demandId };
          }),
          Effect.catch((cause) =>
            Effect.logWarning(
              "Could not read the sender's demand; the message stays unattributed",
              {
                threadId: sent.senderThreadId,
                cause,
              },
            ).pipe(Effect.as(sent)),
          ),
        );

  const dispatchRouted = Effect.fn("ThreadManagementService.dispatchRouted")(function* (
    sent: Parameters<ThreadManagementServiceShape["dispatch"]>[0],
    recorder: Parameters<ThreadManagementServiceShape["dispatch"]>[1],
    requestedAtMs: number,
  ) {
    const observations: Parameters<typeof boundedCandidates>[0] = [];
    const observe: AccountRouting.ObserveAccount = (instance, reason) => {
      observations.push({ id: evidenceKey(instance), reason });
    };
    const command = yield* routeDispatchAccount(
      yield* withSenderDemand(sent),
      requestedAtMs,
      recorder ? observe : undefined,
    );
    if (recorder) {
      const instance =
        command.type === "message.dispatch" ? command.modelSelection?.instanceId : undefined;
      const selected = instance ? evidenceKey(instance) : null;
      yield* recorder.route(selected, boundedCandidates(observations, selected));
    }
    if (
      (command.type === "message.dispatch" || command.type === "delegated_task.request") &&
      command.modelSelection?.quotaAwareAuto &&
      (yield* hasReceipt(command.commandId))
    ) {
      return yield* orchestrator.dispatch(command);
    }
    yield* ensureCommandTranscripts(command);
    yield* assertDispatchTargetEnabled(command);
    const result = yield* orchestrator.dispatch(command);
    if (recorder && result.replayed !== true) yield* recorder.committed(result.storedEvents);
    return result;
  });

  const dispatch: ThreadManagementServiceShape["dispatch"] = Effect.fn(
    "ThreadManagementService.dispatch",
  )(function* (sent, recorder, arrivedAtMs) {
    const requestedAtMs = arrivedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const run = dispatchRouted(sent, recorder, requestedAtMs);
    if (!quotaRouting) return yield* run;
    if (sent.type !== "message.dispatch" && sent.type !== "delegated_task.request")
      return yield* run;
    if (sent.creationSource === "provider" && sent.createdBy === "agent") return yield* run;
    const selection =
      sent.modelSelection ??
      (sent.type === "message.dispatch"
        ? (yield* orchestrator.getThreadShell(sent.threadId))?.modelSelection
        : undefined);
    return yield* selection?.quotaAwareAuto === true ? quotaRouting.withAdmission(run) : run;
  });

  const getProjectThreadRecords: ThreadManagementServiceShape["getProjectThreadRecords"] = (
    input,
    fields,
    filter,
  ) =>
    ensureProjectionTranscript(input.threadId).pipe(
      Effect.andThen(orchestrator.getThreadRecords(input.threadId, fields, filter)),
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectionLoadError({
            projectId: input.projectId,
            threadId: input.threadId,
            cause,
          }),
      ),
      Effect.filterOrFail(
        (projection) =>
          projection.thread.projectId === input.projectId && projection.thread.deletedAt === null,
        (_projection) =>
          new ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );

  const listProjectThreads: ThreadManagementServiceShape["listProjectThreads"] = (input) =>
    orchestrator
      .getShellSnapshot({
        location: input.location ?? "active",
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadManagementProjectThreadsListError({
              projectId: input.projectId,
              cause,
            }),
        ),
        Effect.map((snapshot) =>
          (input.location === "archive" ? snapshot.archivedThreads : snapshot.threads)
            .filter((thread) =>
              input.includeSubagents
                ? thread.lineage.sideChat !== true
                : isListedThreadLineage(thread.lineage),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
                right.id.localeCompare(left.id),
            ),
        ),
      );

  const sendToThread: ThreadManagementServiceShape["sendToThread"] = Effect.fn(
    "ThreadManagementService.sendToThread",
  )(function* (input) {
    const requestedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const target = yield* getProjectThreadRecords(input, ["runs", "providerTurns"]);
    const receipt = Option.getOrUndefined(
      yield* receipts.getByCommandId(input.commandId).pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      ),
    );
    const dispatched = yield* Effect.gen(function* () {
      if (receipt?.status === "accepted") {
        if (receipt.threadId !== input.threadId) {
          return yield* new Orchestrator.OrchestratorCommandIdConflictError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            receiptThreadId: receipt.threadId,
            commandThreadId: input.threadId,
          });
        }
        if (receipt.commandType !== "message.dispatch") {
          return yield* new Orchestrator.OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "message.dispatch",
            cause: "The accepted command was not a message send.",
          });
        }
        return {
          sequence: receipt.resultSequence,
          replayed: true as const,
          storedEvents: yield* orchestrator.readCommandEvents({
            commandId: input.commandId,
            type: "message.dispatch",
          }),
        };
      }
      if (target.thread.archivedAt !== null) {
        return yield* new ThreadManagementThreadArchivedError({
          threadId: input.threadId,
        });
      }
      const steerableRun = latestSteerableRun(target);
      let dispatchMode: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["dispatchMode"];
      if (input.mode === "steer" || input.mode === "restart") {
        if (steerableRun === undefined) {
          return yield* new ThreadManagementNoSteerableRunError({
            threadId: input.threadId,
            mode: input.mode,
          });
        }
        dispatchMode = {
          type: input.mode === "steer" ? "steer_active" : "restart_active",
          targetRunId: steerableRun.id,
        };
      } else if (input.mode === "auto" && steerableRun !== undefined) {
        dispatchMode = { type: "steer_active", targetRunId: steerableRun.id };
      } else {
        dispatchMode = {
          type: input.mode === "queue" ? "queue_after_active" : "start_immediately",
        };
      }

      return yield* dispatch(
        {
          type: "message.dispatch",
          commandId: input.commandId,
          threadId: input.threadId,
          sendToProjectId: input.projectId,
          messageId: input.messageId,
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.demandId === undefined ? {} : { demandId: input.demandId }),
          ...(input.demandSourceRunId === undefined
            ? {}
            : { demandSourceRunId: input.demandSourceRunId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          text: input.text,
          attachments: input.attachments,
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
          ...(input.routingConstraints === undefined
            ? {}
            : { routingConstraints: input.routingConstraints }),
          ...(input.manualContinuationOfRunId === undefined
            ? {}
            : { manualContinuationOfRunId: input.manualContinuationOfRunId }),
          dispatchMode,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        },
        undefined,
        requestedAtMs,
      ).pipe(
        Effect.mapError((error) => {
          if (error._tag !== "OrchestratorSendTargetUnavailableError") return error;
          return error.reason === "archived"
            ? new ThreadManagementThreadArchivedError({ threadId: input.threadId })
            : new ThreadManagementThreadNotFoundError({
                projectId: input.projectId,
                threadId: input.threadId,
              });
        }),
      );
    });
    const projection = yield* getProjectThreadRecords(input, ["runs", "messages", "turnItems"], {
      messageIds: [input.messageId],
      turnItemTypes: ["user_message"],
    });
    const message = projection.messages.find((candidate) => candidate.id === input.messageId);
    const acceptedMessage = dispatched.storedEvents.find(
      ({ event }) =>
        event.type === "message.updated" &&
        event.threadId === input.threadId &&
        event.payload.id === input.messageId,
    )?.event;
    const runId =
      acceptedMessage?.type === "message.updated"
        ? (acceptedMessage.payload.runId ?? acceptedMessage.runId)
        : undefined;
    const run = projection.runs.find((candidate) => candidate.id === runId);
    const turnItem =
      projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" && candidate.messageId === input.messageId,
      ) ?? null;
    const created = dispatched.storedEvents.find(
      ({ event }) =>
        event.type === "run.created" &&
        event.threadId === input.threadId &&
        event.payload.id === runId,
    )?.event;
    if (
      message === undefined ||
      run === undefined ||
      (turnItem === null &&
        !(created?.type === "run.created" && created.payload.status === "queued"))
    ) {
      return yield* new ThreadManagementDurableRunProjectionError({
        threadId: input.threadId,
        messageId: input.messageId,
      });
    }
    // The receipt records the accepted delivery even if the message later moved or its run settled.
    const delivery: ThreadManagementSendResult["delivery"] =
      created?.type === "run.created"
        ? created.payload.status === "queued"
          ? "queued"
          : "started"
        : dispatched.storedEvents.some(
              ({ event }) =>
                event.type === "run-attempt.created" &&
                event.threadId === input.threadId &&
                event.payload.runId === runId,
            )
          ? "restarted"
          : "steered";
    return { dispatch: dispatched, projection, message, run, turnItem, delivery };
  });

  const waitForThread: ThreadManagementServiceShape["waitForThread"] = Effect.fn(
    "ThreadManagementService.waitForThread",
  )(function* (input) {
    const loadError = (cause: unknown) =>
      new ThreadManagementProjectionLoadError({
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      });
    // Taken before the first read, so a run update between that read and
    // the subscription below still replays.
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(input.threadId)
      .pipe(Effect.mapError(loadError));
    const target = yield* getProjectThreadRecords(input, ["runs"]);
    const selectedRun =
      input.runId === undefined
        ? latestRun(target)
        : target.runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && selectedRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (selectedRun === undefined) {
      return { threadId: input.threadId, run: null, timedOut: false };
    }
    // A restart cuts a run and continues it as a new run. Follow that chain,
    // so a cut run is not the answer while its continuation is pending.
    // Runs per matching event and is already covered by the waitForThread span.
    const outcome = Effect.fnUntraced(function* (runs: ReadonlyArray<OrchestrationV2Run>) {
      const current = runs.find((candidate) => candidate.id === selectedRun.id);
      if (current === undefined) {
        return yield* new ThreadManagementRunNotFoundError({
          threadId: input.threadId,
          runId: selectedRun.id,
        });
      }
      const run = latestRestartContinuation(runs, current);
      const pending =
        isOrchestrationV2TerminalRunStatus(run.status) &&
        (yield* orchestrator.restartContinuationPending(run));
      return { run, pending, settled: isOrchestrationV2TerminalRunStatus(run.status) && !pending };
    });
    const untilDelegatedWorkSettled = input.untilDelegatedWorkSettled === true;
    const delegatedWorkResult = Effect.gen(function* () {
      const records = yield* getProjectThreadRecords(
        input,
        ["runs", "messages", "subagents", "providerThreads"],
        { messageRoles: ["user"], monitorNotificationsOnly: true },
      );
      const progress = delegatedTaskProgress(records);
      // A thread rolled back past all its work, with nothing left running, has no answer to wait for.
      if (
        progress.resultRun === undefined &&
        records.runs.every((run) => isOrchestrationV2TerminalRunStatus(run.status))
      ) {
        return latestRun(records);
      }
      if (progress.state !== "result_available") return undefined;
      const pending = yield* orchestrator
        .delegatedTaskResultPending(input.threadId)
        .pipe(Effect.mapError(loadError));
      return pending ? undefined : progress.resultRun;
    });
    const evaluate = Effect.fn("orchestrationV2.threadManagement.evaluate")(function* (
      runs: ReadonlyArray<OrchestrationV2Run>,
    ) {
      const current = yield* outcome(runs);
      if (!current.settled || !untilDelegatedWorkSettled) {
        return { ...current, resultRun: undefined };
      }
      const resultRun = yield* delegatedWorkResult;
      return { ...current, settled: resultRun !== undefined, resultRun };
    });
    const settledResult = (current: Effect.Success<ReturnType<typeof evaluate>>) => ({
      threadId: input.threadId,
      run: current.run,
      timedOut: !current.settled,
      ...(current.resultRun === undefined ? {} : { resultRun: current.resultRun }),
    });
    const initial = yield* evaluate(target.runs);
    if (initial.settled) return settledResult(initial);

    // A declined continuation records no event, so its effect settling wakes
    // the wait too.
    const wait = Stream.merge(
      Stream.mergeAll(
        (
          [
            "run.updated",
            "thread.deleted",
            // What delegated work reads besides runs: tasks and their
            // deliveries, and a provider thread's background tasks.
            ...(untilDelegatedWorkSettled
              ? (["subagent.updated", "provider-thread.updated"] as const)
              : []),
          ] as const
        ).map((eventType) =>
          orchestrator.streamStoredEventsFrom({
            threadId: input.threadId,
            afterSequence,
            eventType,
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(loadError),
        Stream.filter(
          (stored) =>
            untilDelegatedWorkSettled ||
            stored.event.type !== "run.updated" ||
            stored.event.payload.id === selectedRun.id ||
            stored.event.payload.restartContinuationOfRunId !== undefined,
        ),
      ),
      initial.pending
        ? Stream.fromEffect(orchestrator.awaitRestartContinuation(initial.run))
        : Stream.empty,
    ).pipe(
      Stream.mapEffect(() =>
        getProjectThreadRecords(input, ["runs"]).pipe(
          Effect.flatMap((current) => evaluate(current.runs)),
        ),
      ),
      Stream.filter((current) => current.settled),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(Math.max(1, input.timeoutMs))),
    );
    const waited = Option.flatten(yield* wait);
    if (Option.isSome(waited)) return settledResult(waited.value);
    // The run may have reached a terminal status while the timeout was
    // winning the race; the final projection read decides what actually
    // happened, so only a still-active run counts as timed out.
    return settledResult(yield* evaluate((yield* getProjectThreadRecords(input, ["runs"])).runs));
  });

  const awaitRunThenOrganize = Effect.fnUntraced(function* (
    input: Parameters<ThreadManagementServiceShape["organizeAfterRun"]>[0],
  ) {
    // A notification or delegated result can start the next run as this one ends, which refuses
    // the command. That run continues the same work, so the command waits for it instead.
    const automaticActiveRun = Effect.fnUntraced(function* () {
      const active = latestActiveRun(yield* getProjectThreadRecords(input, ["runs"]));
      if (active === undefined) return undefined;
      const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
        messageRoles: ["user"],
        messageIds: [active.userMessageId],
      });
      const message = messages.find((candidate) => candidate.id === active.userMessageId);
      return message?.notification !== undefined || message?.delegatedCompletion !== undefined
        ? active
        : undefined;
    });
    const request = { runId: input.runId, action: input.action };
    // A settle, archive, unsettle or newer request since replaces this one.
    const stillRequested = getProjectThreadRecords(input, []).pipe(
      Effect.map(
        ({ thread }) =>
          thread.organizeAfterRun?.runId === request.runId &&
          thread.organizeAfterRun.action === request.action,
      ),
    );
    let runId = input.waitingOnRunId ?? input.runId;
    // A restart while waiting for the next run must resume it, not the one that already completed.
    const follow = Effect.fnUntraced(function* (nextRunId: RunId) {
      runId = nextRunId;
      yield* orchestrator.dispatch({
        type: "thread.organize-after-run.set",
        commandId: CommandId.make(
          `server:organize-after-run-follow:${input.threadId}:${input.runId}:${nextRunId}`,
        ),
        threadId: input.threadId,
        organizeAfterRun: { ...request, waitingOnRunId: nextRunId },
        onlyIfCurrent: request,
      });
    });
    for (;;) {
      const { run } = yield* waitForThread({
        projectId: input.projectId,
        threadId: input.threadId,
        runId,
        timeoutMs: SETTLE_AFTER_RUN_WAIT_MS,
      });
      if (run?.status !== "completed") return;
      if (!(yield* stillRequested)) return;
      // A restart can resume after newer runs: someone's message is work the agent did not see,
      // and a started automatic run is waited on like one that refuses the command below.
      const later = (yield* getProjectThreadRecords(input, ["runs"])).runs
        .filter(
          (candidate) =>
            candidate.ordinal > run.ordinal &&
            !(candidate.status === "cancelled" && candidate.startedAt === null),
        )
        .toSorted((left, right) => left.ordinal - right.ordinal);
      if (later.length > 0) {
        const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
          messageRoles: ["user"],
          messageIds: later.map((candidate) => candidate.userMessageId),
        });
        const automatic = new Set(
          messages
            .filter(
              (message) =>
                message.notification !== undefined || message.delegatedCompletion !== undefined,
            )
            .map((message) => message.id),
        );
        if (later.some((candidate) => !automatic.has(candidate.userMessageId))) return;
        const started = later.filter((candidate) => candidate.status !== "queued").at(-1);
        if (started !== undefined) {
          yield* follow(started.id);
          continue;
        }
      }
      if (runId !== input.runId) {
        // The agent did not see this work when it asked to settle, so work that holds completion keeps the thread active.
        const shell = yield* orchestrator.getThreadShell(input.threadId);
        if (backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])) return;
      }
      // A finished task's result starts a run that continues this work, but only moments after
      // it lands; settling in between would reopen the thread, so wait for that run instead.
      const { subagents } = yield* getProjectThreadRecords(input, ["subagents"], {
        omitSettledSubagents: true,
      });
      const nowMs = yield* Clock.currentTimeMillis;
      if (subagents.some((task) => taskResultUndelivered(task, nowMs))) {
        yield* Effect.sleep(TASK_RESULT_DELIVERY_POLL);
        continue;
      }
      const next = yield* dispatch(
        input.action === "settle"
          ? {
              type: "thread.settle",
              commandId: CommandId.make(`server:settle-after-run:${run.id}`),
              threadId: input.threadId,
              settledReason: "agent",
              // Like auto-settles, stamp the completion: clients only silence settles stamped after it.
              ...(run.completedAt === null ? {} : { settledAt: run.completedAt }),
            }
          : {
              type: "thread.archive",
              commandId: CommandId.make(`server:archive-after-run:${run.id}`),
              threadId: input.threadId,
              onlyIfNoQueuedMessage: true,
            },
      ).pipe(
        Effect.as(undefined),
        Effect.catch((error) =>
          automaticActiveRun().pipe(
            Effect.filterOrFail(
              (active): active is OrchestrationV2Run => active !== undefined,
              () => error,
            ),
          ),
        ),
      );
      if (next === undefined) return;
      yield* follow(next.id);
    }
  });

  /** The parent's shell when its own agent asks or it has candidate children, and those running. */
  const readParentAndRunningChildren = Effect.fn(
    "orchestrationV2.threadManagement.readParentAndRunningChildren",
  )(function* (parentId: ThreadId, needsParent: boolean) {
    const index = yield* orchestrator.listActiveShellIndex();
    const candidates = index
      .filter((entry) => entry.mayBeLive && entry.localParentThreadId === parentId)
      .map((entry) => entry.id);
    if (candidates.length === 0 && !needsParent) return { parent: undefined, children: [] };
    const snapshot = yield* orchestrator.getShellSnapshot({
      location: "active",
      threadIds: [parentId, ...candidates],
    });
    const parent = snapshot.threads.find((thread) => thread.id === parentId);
    const children = snapshot.threads.filter((thread) => thread.id !== parentId);
    return { parent, children: runningChildrenOfParent(parent, children) };
  });

  const organizeAfterRunWaiters = new Set<string>();

  // The request stays stored while the server stops mid-wait, so the next start resumes it.
  const organizeAfterRun: ThreadManagementServiceShape["organizeAfterRun"] = Effect.fn(
    "orchestrationV2.threadManagement.organizeAfterRun",
  )(function* (input) {
    // An idempotent retry of the same request must not start a second waiter.
    const key = `${input.threadId}:${input.runId}:${input.action}`;
    if (organizeAfterRunWaiters.has(key)) return;
    organizeAfterRunWaiters.add(key);
    yield* awaitRunThenOrganize(input).pipe(
      Effect.onExit((exit) =>
        Exit.hasInterrupts(exit)
          ? Effect.void
          : orchestrator
              .dispatch({
                type: "thread.organize-after-run.set",
                // One waiter runs per request, so it clears once and its receipt cannot be reused.
                commandId: CommandId.make(`server:organize-after-run-clear:${key}`),
                threadId: input.threadId,
                organizeAfterRun: null,
                onlyIfCurrent: { runId: input.runId, action: input.action },
              })
              .pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.ensuring(Effect.sync(() => organizeAfterRunWaiters.delete(key))),
    );
  });

  const resumeOrganizeAfterRun = Effect.fn(
    "orchestrationV2.threadManagement.resumeOrganizeAfterRun",
  )(function* () {
    const pending = yield* orchestrator.listThreadsOrganizingAfterRun();
    yield* Effect.forEach(pending, ({ threadId, projectId, organizeAfterRun: request }) =>
      organizeAfterRun({ projectId, threadId, ...request }).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(layerScope),
      ),
    );
  });

  const organizeThread: ThreadManagementServiceShape["organizeThread"] = Effect.fn(
    "orchestrationV2.threadManagement.organizeThread",
  )(function* (input) {
    const { parent, children } = yield* readParentAndRunningChildren(
      input.threadId,
      input.byOwnAgent,
    );
    // Applying it now would stop the session serving the agent's own turn.
    const ownRunId = input.byOwnAgent ? (parent?.activeRunId ?? null) : null;
    // Children keep running: settling and archiving are reversible, so the warning rides on the result.
    const runningChildren = runningChildrenWarning(input.action, ownRunId !== null, children);
    const warning = runningChildren === undefined ? {} : { runningChildren };
    if (parent !== undefined && ownRunId !== null) {
      yield* orchestrator.dispatch({
        type: "thread.organize-after-run.set",
        commandId: input.commandId,
        threadId: parent.id,
        organizeAfterRun: { runId: ownRunId, action: input.action },
      });
      yield* organizeAfterRun({
        projectId: parent.projectId,
        threadId: parent.id,
        runId: ownRunId,
        action: input.action,
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(layerScope));
      return input.action === "settle"
        ? ({ settlesWhenTurnEnds: true, ...warning } as const)
        : ({ archivesWhenTurnEnds: true, ...warning } as const);
    }
    const result = yield* dispatch(
      input.action === "settle"
        ? {
            type: "thread.settle",
            commandId: input.commandId,
            threadId: input.threadId,
            settledReason: "agent",
          }
        : { type: "thread.archive", commandId: input.commandId, threadId: input.threadId },
    );
    return { sequence: result.sequence, ...warning };
  });

  const interruptThread: ThreadManagementServiceShape["interruptThread"] = Effect.fn(
    "ThreadManagementService.interruptThread",
  )(function* (input) {
    const target = yield* getProjectThreadRecords(input, ["runs", "providerTurns"]);
    const explicitRun =
      input.runId === undefined
        ? undefined
        : target.runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && explicitRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (explicitRun !== undefined && isOrchestrationV2TerminalRunStatus(explicitRun.status)) {
      return {
        type: "already_terminal",
        run: explicitRun as OrchestrationV2Run & {
          readonly status: OrchestrationV2TerminalRunStatus;
        },
      } as const;
    }
    const interruptibleRun = latestActiveRun(target);
    if (interruptibleRun === undefined) {
      if (input.runId === undefined) {
        return { type: "no_active_run" } as const;
      }
      return yield* new ThreadManagementThreadNotInterruptibleError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (input.runId !== undefined && interruptibleRun.id !== input.runId) {
      return yield* new ThreadManagementThreadNotInterruptibleError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    const dispatch = yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: interruptibleRun.id,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    return { type: "interrupt_requested", run: interruptibleRun, dispatch } as const;
  });

  const forceStopThread: ThreadManagementServiceShape["forceStopThread"] = Effect.fn(
    "ThreadManagementService.forceStopThread",
  )(
    function* (input) {
      // Under the thread lock no new run can be created between the check and the kill. The
      // settlement below dispatches, which takes that lock itself, so it runs after release.
      const { records, target, killed } = yield* threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* orchestrator.getThreadRecords(input.threadId, [
            "runs",
            "providerThreads",
            "providerTurns",
          ]);
          // The run Force stop acts on: the active one, else the latest that started. Queued
          // follow-ups never ran, so they neither count as targets nor supersede the request.
          const target =
            latestActiveRun(records) ??
            records.runs
              .filter((run) => run.status !== "queued")
              .reduce<OrchestrationV2Run | undefined>(
                (current, run) =>
                  current === undefined || run.ordinal > current.ordinal ? run : current,
                undefined,
              );
          if (input.runId !== undefined && input.runId !== target?.id) {
            return yield* new OrchestrationV2ForceStopThreadError({
              threadId: input.threadId,
              reason: "superseded",
            });
          }
          // Shared scopes are never tracked per thread, so this only kills the thread's own agent.
          const killed = yield* agentScope.kill(input.threadId);
          return { records, target, killed };
        }),
      );
      const sessionIds = new Set(
        records.providerThreads.flatMap((providerThread) =>
          providerThread.appThreadId === input.threadId && providerThread.providerSessionId !== null
            ? [providerThread.providerSessionId]
            : [],
        ),
      );
      // A run that already ended may still hold background work; settling it is a no-op otherwise.
      const run = target;
      if (run !== undefined) {
        const active = isActiveRun(run);
        const providerTurn = records.providerTurns.findLast(
          (turn) =>
            turn.runAttemptId === run.activeAttemptId && (!active || turn.status === "running"),
        );
        const commandId = CommandId.make(
          `server:force-stop:${run.id}:${yield* Clock.currentTimeMillis}`,
        );
        yield* providerTurn === undefined && !active
          ? Effect.void
          : providerTurn === undefined
            ? orchestrator.dispatch({
                type: "run.interrupt",
                commandId,
                threadId: input.threadId,
                runId: run.id,
                reason: FORCE_STOP_REASON,
              })
            : orchestrator.dispatch({
                type: "thread.background-work.settle",
                commandId,
                threadId: input.threadId,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                reason: FORCE_STOP_REASON,
              });
      }
      const ownProviderThreadIds = records.providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === input.threadId ? [providerThread.id] : [],
      );
      const detach = (providerSessionId: ProviderSessionId) =>
        sessions
          .detach({ providerSessionId, threadId: input.threadId, detail: FORCE_STOP_REASON })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.force-stop-detach-failed", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.forkIn(layerScope),
          );
      let shared = false;
      const sharedWith = new Set<ThreadId>();
      const releases: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly fiber: Fiber.Fiber<boolean, ProviderSessionManager.ProviderSessionManagerV2Error>;
      }> = [];
      for (const providerSessionId of sessionIds) {
        if (!(yield* sessions.isLive(providerSessionId))) continue;
        // Decided just before teardown, so the reply matches what happens to the process.
        const others = yield* sessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        for (const threadId of others) sharedWith.add(threadId);
        if (others.length > 0) {
          shared = true;
          yield* detach(providerSessionId);
          continue;
        }
        // The session manager re-checks atomically with turn starts and keeps a session a
        // sibling began using in the meantime.
        const fiber = yield* sessions
          .releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds,
            reason: "manual_shutdown",
            detail: FORCE_STOP_REASON,
          })
          .pipe(Effect.forkIn(layerScope));
        releases.push({ providerSessionId, fiber });
      }
      // Teardown waits on the provider's own exit paths; past this bound it keeps going on its own.
      let releasing = false;
      for (const release of releases) {
        const released = yield* Fiber.join(release.fiber).pipe(
          Effect.timeoutOption(FORCE_STOP_RELEASE_WAIT),
        );
        if (Option.isNone(released)) {
          releasing = true;
        } else if (!released.value) {
          shared = true;
          yield* detach(release.providerSessionId);
        }
      }
      return {
        outcome: killed ? "killed" : shared ? "shared" : releasing ? "releasing" : "released",
        sharedWithThreadIds: [...sharedWith],
      } as const;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isForceStopThreadError(cause)
            ? cause
            : new OrchestrationV2ForceStopThreadError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const stopWorkflow: ThreadManagementServiceShape["stopWorkflow"] = Effect.fn(
    "ThreadManagementService.stopWorkflow",
  )(
    function* (input) {
      const records = yield* orchestrator
        .getThreadRecords(input.threadId, ["subagents", "runs", "providerThreads"])
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      if (records.thread.deletedAt !== null) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      // Check mode limits under the lock so users cannot raise modes between validation and Stop.
      const limit = yield* DispatchModeLimit;
      const exceeded =
        limit === undefined ? undefined : exceededDispatchModeLimit(limit, records.thread);
      if (limit !== undefined && exceeded !== undefined) {
        if (limit.refused !== undefined) {
          yield* Ref.set(limit.refused, {
            threadId: input.threadId,
            runtimeMode: records.thread.runtimeMode,
            interactionMode: records.thread.interactionMode,
            mode: exceeded,
          });
        }
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const task = records.subagents.find((candidate) => candidate.id === input.subagentId);
      if (
        task === undefined ||
        task.threadId !== input.threadId ||
        task.workflow === undefined ||
        task.status !== "running"
      ) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "not-running" });
      }
      if (task.origin !== "provider_native" || task.driver !== "claudeAgent") {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      const providerThreadId =
        task.providerThreadId ??
        records.runs.find((run) => run.id === task.runId)?.providerThreadId;
      const providerThread = records.providerThreads.find(
        (candidate) =>
          candidate.id === providerThreadId &&
          candidate.appThreadId === input.threadId &&
          candidate.providerInstanceId === task.providerInstanceId &&
          candidate.driver === task.driver,
      );
      const taskId = task.nativeTaskRef?.nativeId;
      if (providerThread?.providerSessionId == null || taskId == null || taskId.length === 0) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const runtime = yield* sessions
        .get(providerThread.providerSessionId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      if (Option.isNone(runtime)) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      if (runtime.value.stopTask === undefined) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      // Bounded so a provider that never answers cannot hold the thread lock.
      yield* runtime.value.stopTask({ providerThread, taskId }).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2StopWorkflowError({
              ...input,
              reason: "stop-failed",
              cause,
            }),
        ),
      );
    },
    (effect, input) => effect.pipe((effect) => threadDispatch.withLock(input.threadId, effect)),
  );

  const stopDelegatedTasks: ThreadManagementServiceShape["stopDelegatedTasks"] = Effect.fn(
    "ThreadManagementService.stopDelegatedTasks",
  )(function* (input) {
    const { subagents } = yield* orchestrator.getThreadRecords(input.threadId, ["subagents"]);
    const failures: Array<
      Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
    > = [];
    const stoppedChildThreadIds = new Set<ThreadId>();
    for (const task of subagents) {
      if (task.origin !== "app_owned") continue;
      // A command ends with its result here; the command runner then stops its processes.
      if (task.command !== undefined) {
        if (task.result !== null) continue;
        yield* dispatch({
          type: "delegated_task.command.complete",
          commandId: CommandId.make(`${input.commandId}:stop:${task.id}`),
          parentThreadId: input.threadId,
          taskId: task.id,
          status: "interrupted",
          result:
            input.reason === undefined
              ? "Stopped with its parent."
              : `Stopped with its parent: ${input.reason}`,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to stop a command task", {
              parentThreadId: input.threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
        continue;
      }
      if (task.childThreadId === null) {
        // A task in a linked environment ends here; its follower then stops it there.
        // One with its result keeps it, but its thread there may run follow-up work.
        if (task.remoteChild === undefined) continue;
        const commandId = CommandId.make(`${input.commandId}:stop:${task.id}`);
        yield* dispatch(
          task.result === null
            ? {
                type: "delegated_task.remote.complete",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
                status: "interrupted",
                result:
                  input.reason === undefined
                    ? "Stopped with its parent."
                    : `Stopped with its parent: ${input.reason}`,
              }
            : {
                type: "delegated_task.remote.stop",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
              },
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to stop a delegated task", {
              parentThreadId: input.threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
        continue;
      }
      const threadId = task.childThreadId;
      // Follow-up tasks reuse a child thread; walk its subtree only once.
      if (stoppedChildThreadIds.has(threadId)) continue;
      stoppedChildThreadIds.add(threadId);
      yield* dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`${input.commandId}:stop:${threadId}`),
        threadId,
        stopDelegatedTasks: false,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }).pipe(
        Effect.andThen(stopDelegatedTasks({ ...input, threadId })),
        Effect.catch((error) =>
          Effect.logWarning("Unable to stop a delegated task", {
            parentThreadId: input.threadId,
            threadId,
            error,
          }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
        ),
      );
    }
    if (failures[0] !== undefined) return yield* failures[0];
  });

  yield* forkParked(resumeOrganizeAfterRun().pipe(Effect.ignoreCause({ log: true })));

  return ThreadManagementService.of({
    ensureLegacyTranscript,
    searchThreadStream: (input) =>
      Stream.unwrap(
        ensureProjectionTranscript(input.threadId).pipe(
          Effect.as(orchestrator.searchThreadStream(input)),
        ),
      ),
    searchThread: Effect.fn("ThreadManagementService.searchThread")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.searchThread(input)),
      );
    }),
    dispatch,
    getThreadHistoryPage: Effect.fn("ThreadManagementService.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(
            orchestrator.getThreadHistoryPage(
              threadId,
              cursor,
              throughEntryId,
              conversationOnly,
              workMode,
            ),
          ),
        );
      },
    ),
    getTimelinePage: Effect.fn("ThreadManagementService.getTimelinePage")(
      function (threadId, options) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getTimelinePage(threadId, options)),
        );
      },
    ),
    getMessageCount: Effect.fn("ThreadManagementService.getMessageCount")(function (threadId) {
      return ensureProjectionTranscript(threadId).pipe(
        Effect.andThen(orchestrator.getMessageCount(threadId)),
      );
    }),
    getTurnItem: Effect.fn("ThreadManagementService.getTurnItem")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.getTurnItem(input)),
        Effect.map(turnItemDetailResult),
      );
    }),
    getThreadRecords: Effect.fn("ThreadManagementService.getThreadRecords")(
      function (threadId, fields, filter) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
        );
      },
    ),
    getThreadProjection,
    getCheckpointContext,
    getThreadSnapshot,
    getThreadTranscript,
    getThreadSnapshotWindow,
    getProjectThreadRecords,
    getShellSnapshot: orchestrator.getShellSnapshot,
    listActiveSubagentThreadIds: orchestrator.listActiveSubagentThreadIds,
    countThreads: orchestrator.countThreads,
    listActiveShellIndex: orchestrator.listActiveShellIndex,
    listOlderSettledThreads: orchestrator.listOlderSettledThreads,
    readShellSnapshot: orchestrator.readShellSnapshot,
    getThreadShell: orchestrator.getThreadShell,
    listProjectThreads,
    sendToThread,
    ...(quotaRouting ? { previewQuotaRoute: quotaRouting.availability } : {}),
    assertProviderInstanceEnabled,
    isProviderInstanceEnabledForProject,
    hasReceipt,
    acceptedCommandSequence,
    waitForThread,
    organizeAfterRun,
    organizeThread,
    interruptThread,
    stopDelegatedTasks,
    stopWorkflow,
    forceStopThread,
    getThreadEventSequence: orchestrator.getThreadEventSequence,
    recoverDelegatedTask: orchestrator.recoverDelegatedTask,
    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
    restartContinuationPending: orchestrator.restartContinuationPending,
    streamStoredEvents: orchestrator.streamStoredEvents,
    streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
    streamDomainEvents: orchestrator.streamDomainEvents,
  });
});

const layerLegacyV1ThreadImporterNoop = Layer.succeed(
  LegacyV1ThreadImporter.LegacyV1ThreadImporter,
  LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
    pendingThreadCount: Effect.succeed(0),
    reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
    ensureTranscript: Effect.fn("LegacyV1ThreadImporter.ensureTranscript")(function () {
      return Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 });
    }),
    importPendingTranscripts: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
  }),
);

export const layer: Layer.Layer<
  ThreadManagementService,
  never,
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = Layer.effect(ThreadManagementService, make).pipe(
  Layer.provide(layerLegacyV1ThreadImporterNoop),
  Layer.provide(ThreadCommandExecutor.layer),
);

export const layerWithLegacyImporter: Layer.Layer<
  ThreadManagementService,
  never,
  | LegacyV1ThreadImporter.LegacyV1ThreadImporter
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = Layer.effect(ThreadManagementService, make).pipe(Layer.provide(ThreadCommandExecutor.layer));
