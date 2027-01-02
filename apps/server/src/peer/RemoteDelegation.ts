import { runAbortReport } from "@t3tools/provider-core/server/subagentProjection";
import { threadWork } from "@t3tools/contracts/orchestrationV2";
import type { QuotaProfileBinding, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  linkedWorkflowSeat,
  workflowParticipant,
  workflowTargetOptionsMatch,
  type LinkedWorkflowSeat,
  type WorkflowDependent,
} from "@t3tools/contracts/providerWorkflow";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  type ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type RepositoryIdentity,
  repositoryKeysOf,
  repositoryMatchRank,
} from "@t3tools/contracts/environment";
import type {
  OrchestrationV2OpeningTurn,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Tool from "effect/ai/Tool";
import {
  SUBAGENT_REPLY_TURN_ITEM_TYPES,
  RESTART_BEFORE_START_REPORT,
  withExecutedModelNote,
} from "@t3tools/provider-core/server/subagentProjection";

import { withLegacyOptionSelections } from "@t3tools/shared/model";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  advertisedSlug,
  delegatedTaskRolePreference,
  overrideOptions,
  requireOfferedOptions,
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  reviewRecordNote,
  reviewRequest,
  reviewRoundLimitFailure,
  taskPrompt,
  withoutAgentModePicks,
  WORKTREE_TARGET_REUSED_MESSAGE,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import { instructionDigest, verdictRequest } from "../orchestration-v2/reviewRecord.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as WorkflowRefusal from "../orchestration-v2/workflowRefusal.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { classifyPeerFailure } from "./PeerFailure.ts";
import { delegateResultReceipt, pendingResultBinding } from "./DelegateResultReceipt.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { isPeerRefused, linkedEnvironmentsOffThere, type PeerRefused } from "./PeerMcpClient.ts";

/** The reply types `subagentResultForRun` takes a run's result from, read here off the thread there. */
const replyTypes: ReadonlyArray<string> = SUBAGENT_REPLY_TURN_ITEM_TYPES;
/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const MAX_LAUNCH_STATUS_ATTEMPTS = 5;
const FOLLOW_MAX_BACKOFF = Duration.seconds(30);
/** After this retry window, a thread that could not be settled there stays active. */
const SETTLE_RETRY_WINDOW_MS = Duration.toMillis(Duration.minutes(20));
/** Starts at two seconds for each follow step and backs off to 30 seconds. */
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

function matchedRemoteName(
  source: RepositoryIdentity,
  candidate: RepositoryIdentity | null | undefined,
) {
  if (!candidate) return undefined;
  const theirs = repositoryKeysOf(candidate);
  const key = repositoryKeysOf(source).find((key) => theirs.includes(key));
  if (key === undefined) return undefined;
  return candidate.origin && key === theirs[0] ? "origin" : candidate.locator.remoteName;
}

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;
type LaunchReply = {
  readonly runId: RunId | null;
  readonly modelSelection?: ModelSelection;
};

/** A task's launch there, as sent and as sent again, from this process or after a restart. */
interface RemoteLaunch {
  readonly scope: ThreadScope;
  readonly taskId: NodeId;
  readonly commandId: CommandId;
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
  readonly arguments: Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;
  readonly ignorableArguments: ReadonlyArray<string>;
  readonly demandId: string | null;
}

/** What a restart needs to send a launch again under the same key; the rest is the task's record. */
const PendingLaunch = Schema.fromJsonString(
  Schema.Struct({
    commandId: CommandId,
    requestNamespace: Schema.String,
    arguments: ProjectToolkit.tools.t3_thread_launch.parametersSchema,
    ignorableArguments: Schema.Array(Schema.String),
    demandId: Schema.NullOr(Schema.String),
  }),
);
const encodePendingLaunch = Schema.encodeEffect(PendingLaunch);
const decodePendingLaunch = Schema.decodeUnknownEffect(PendingLaunch);
const PENDING_LAUNCH_PAGE = 100;

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      parent: {
        readonly thread: OrchestrationV2ThreadProjection["thread"];
        readonly runId: RunId;
        readonly nodeId: NodeId;
      },
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
      request: { readonly key: string; readonly commandId: CommandId },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * The remote child's verified parked ref and commit SHA while it is settled as parked, or
     * undefined when active, settled for another reason, or unreachable.
     */
    readonly parkedWork: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadDetail["parkedWork"]>;
    /**
     * Reconciles legacy failed remote tasks for `workKey` that lack a `runId` by asking each
     * peer for its `remoteChild.threadId` while linked environments are enabled. Only a peer's
     * `thread_not_found` with `threadAbsence: "never_created"` confirms `refusedBeforeStart`
     * and frees a delegate slot; reachable, deleted, older-peer, and unreachable rows stay counted.
     */
    readonly reconcileUnstartedItemTasks: (
      scope: ThreadScope,
      workKey: string,
    ) => Effect.Effect<boolean>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

const isPeerThreadNeverCreated = (error: OrchestratorMcpFailure): boolean =>
  isPeerRefused(error) &&
  error.code === "thread_not_found" &&
  error.threadAbsence === "never_created";

/**
 * Retries a delegated-task dispatch once after reconciling unstarted legacy remote tasks for the
 * exact `workKey` named by `OrchestratorItemDelegateLimitError`.
 */
export const retryOnItemDelegateLimit = <A, E extends { readonly _tag?: string }, R>(
  remote: Pick<RemoteDelegation["Service"], "reconcileUnstartedItemTasks">,
  scope: ThreadScope,
  capExemption: OrchestratorMcpDelegateTaskInput["capExemption"],
  dispatch: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  dispatch().pipe(
    Effect.catchIf(
      (
        error,
      ): error is Extract<
        E,
        { readonly _tag: "OrchestratorItemDelegateLimitError"; readonly workKey: string }
      > => error._tag === "OrchestratorItemDelegateLimitError" && capExemption === undefined,
      (error) =>
        remote
          .reconcileUnstartedItemTasks(scope, error.workKey)
          .pipe(Effect.flatMap((retry) => (retry ? dispatch() : Effect.fail(error)))),
    ),
  );

const encodeKeyPair = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const followRetry = yield* FollowRetrySchedule;
  const settleRetry = followRetry.pipe(
    Schedule.while(
      ({ elapsed, duration }) => elapsed + Duration.toMillis(duration) <= SETTLE_RETRY_WINDOW_MS,
    ),
  );
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  const taskEnded = (parentThreadId: ThreadId, taskId: NodeId, sequence: number) =>
    threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );

  // The caller already has its task. A later refusal cannot establish what the first
  // request did. Only a transport loss warrants sending the launch again.
  const recoverLaunch = Effect.fn("RemoteDelegation.recoverLaunch")(function* (
    scope: ThreadScope,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
    resend: Effect.Effect<LaunchReply, OrchestratorMcpFailure> | undefined,
  ) {
    const parentThreadId = scope.thread.threadId;
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { task } = yield* readTask(parentThreadId, taskId);
    if (task?.result !== null) return;
    const sending = yield* Semaphore.make(1);
    let attempts = 0;
    const probe = forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
        maxCharsPerItem: 1,
      })
      .pipe(
        Effect.flatMap(({ thread, recentRuns }) => {
          // A later message can already have started another run on this thread.
          const runId =
            recentRuns?.find((run) => run.ordinal === 1)?.runId ??
            (thread.runCount === 1 ? thread.latestRunId : null);
          return thread.threadId === remote.threadId && runId !== null
            ? Effect.succeed({ runId })
            : Effect.fail(
                new OrchestratorMcpFailure({
                  code: "run_not_found",
                  message: "The linked environment did not return the launch run.",
                }),
              );
        }),
        Effect.retry({
          schedule: followRetry,
          while: (error) => {
            const policy = classifyPeerFailure(error);
            if (error === linkedEnvironmentsOffThere || policy.delegatedRelaunch === "transient")
              return true;
            return (
              (policy.postDispatchOutcomeUnknown ||
                error.code === "thread_not_found" ||
                error.code === "run_not_found") &&
              ++attempts < MAX_LAUNCH_STATUS_ATTEMPTS
            );
          },
        }),
      );
    const recover =
      resend === undefined
        ? probe
        : sending
            .withPermits(1)(resend)
            .pipe(
              Effect.retry({
                schedule: followRetry,
                while: (error) => classifyPeerFailure(error).delegatedRelaunch === "transient",
              }),
              Effect.catch(() => probe),
            );
    // Cut short reads and backoff, but let a launch already sent answer before the owed stop.
    return yield* recover.pipe(
      Effect.raceFirst(
        taskEnded(parentThreadId, taskId, sequence).pipe(
          Effect.andThen(sending.take(1)),
          Effect.asVoid,
        ),
      ),
    );
  });

  const sendLaunch = (launch: RemoteLaunch) =>
    forwarding
      .call(
        launch.scope,
        ProjectToolkit.tools.t3_thread_launch,
        launch.remoteChild.environmentId,
        launch.arguments,
        { ignorableArguments: launch.ignorableArguments, demandId: launch.demandId },
      )
      .pipe(
        Effect.filterOrElse(
          (result) => result.threadId === launch.remoteChild.threadId,
          // A peer that predates the chosen id launched a thread nothing here follows.
          (result) => {
            const orphan = { ...launch.remoteChild, threadId: result.threadId };
            return stopThere(followScope(launch.scope.thread, orphan), orphan, "stop").pipe(
              Effect.ignoreCause({ log: true }),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message:
                      "The linked environment is too old to launch a delegated task. Update it.",
                  }),
                ),
              ),
            );
          },
        ),
      );

  /** The destination may have chosen a role's model or its own Auto pick. */
  const attachRun = (launch: RemoteLaunch, launched: LaunchReply) =>
    threads
      .dispatch({
        type: "delegated_task.remote.attach-run",
        commandId: CommandId.make(`${launch.commandId}:attach-run`),
        parentThreadId: launch.scope.thread.threadId,
        taskId: launch.taskId,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
        ...(launched.modelSelection === undefined
          ? {}
          : { modelSelection: launched.modelSelection }),
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.attach-run-failed", {
            taskId: launch.taskId,
            cause,
          }),
        ),
        Effect.ignore,
      );

  // A task that ended here before its launch answered may have had a stop sent there before
  // the launch's thread existed, which recorded it as stopped there. It owes that thread a
  // stop, recorded once for this launch, which the follower then sends.
  const stopAfterLaunch = (launch: RemoteLaunch) =>
    readTask(launch.scope.thread.threadId, launch.taskId).pipe(
      Effect.flatMap(({ task: here }) =>
        here?.status !== "cancelled" && here?.status !== "interrupted"
          ? Effect.void
          : threads
              .dispatch({
                type: "delegated_task.remote.stop",
                commandId: CommandId.make(`${launch.commandId}:stop-after-launch`),
                parentThreadId: launch.scope.thread.threadId,
                taskId: launch.taskId,
              })
              .pipe(Effect.asVoid),
      ),
    );

  /**
   * Finds out what a launch whose answer was lost did, sending it again only after a transport
   * loss, and returns the write the task then owes here, which its caller retries.
   */
  const recoverAnswer = (launch: RemoteLaunch, resend: boolean) =>
    recoverLaunch(
      launch.scope,
      launch.taskId,
      launch.remoteChild,
      resend ? sendLaunch(launch) : undefined,
    ).pipe(
      Effect.flatMap((reply) => (reply === undefined ? Effect.void : attachRun(launch, reply))),
      Effect.as(stopAfterLaunch(launch)),
      Effect.catchTags({
        OrchestratorMcpFailure: () =>
          Effect.succeed(
            complete(
              launch.scope.thread.threadId,
              launch.taskId,
              "failed",
              `Remote status uncertain. The child ${formatThreadLink(launch.remoteChild)} was left untouched. Use task_cancel to stop it.`,
              undefined,
            ),
          ),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("remote-delegation.launch-recovery-failed", {
          taskId: launch.taskId,
          cause,
        }).pipe(Effect.as(stopAfterLaunch(launch))),
      ),
    );

  // Written before the launch is sent and removed once its answer is recorded here: whether it
  // has one is otherwise known only to the process that sent it.
  const rememberLaunch = (launch: RemoteLaunch) =>
    encodePendingLaunch({
      commandId: launch.commandId,
      requestNamespace: launch.scope.requestNamespace,
      arguments: launch.arguments,
      ignorableArguments: launch.ignorableArguments,
      demandId: launch.demandId,
    }).pipe(
      Effect.flatMap(
        (json) => sql`INSERT INTO pending_remote_launches (task_id, parent_thread_id, launch_json)
          VALUES (${launch.taskId}, ${launch.scope.thread.threadId}, ${json})`,
      ),
      Effect.tapError((cause) =>
        Effect.logWarning("remote-delegation.launch-record-failed", {
          taskId: launch.taskId,
          cause,
        }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to record the launch before sending it.",
          }),
      ),
    );

  const forgetLaunch = (taskId: NodeId) =>
    sql`DELETE FROM pending_remote_launches WHERE task_id = ${taskId}`.pipe(Effect.asVoid);

  /** Tasks whose launch this process is sending or resuming, which other follows leave to it. */
  const launching = new Set<NodeId>();

  /**
   * A launch a restart cut off before its answer was recorded here. The other side may still be
   * preparing its thread, so the launch is sent again under its key, which that side answers
   * once, instead of the task failing for a thread not there yet.
   */
  const resumeLaunch = Effect.fn("RemoteDelegation.resumeLaunch")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    json: string,
  ) {
    const kept = yield* decodePendingLaunch(json).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("remote-delegation.pending-launch-unreadable", { taskId, cause }),
      ),
      Effect.option,
    );
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remoteChild = task?.remoteChild;
    if (Option.isSome(kept) && task !== undefined && remoteChild !== undefined) {
      const launch: RemoteLaunch = {
        scope: {
          ...followScope(
            { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
            remoteChild,
          ),
          // The key there was scoped to the caller that first sent it.
          requestNamespace: kept.value.requestNamespace,
        },
        taskId,
        commandId: kept.value.commandId,
        remoteChild,
        arguments: kept.value.arguments,
        ignorableArguments: kept.value.ignorableArguments,
        demandId: kept.value.demandId,
      };
      // That side answers a launch sent again under its key only once it holds the first no
      // longer, so the stop the task owes reaches the thread it launched. One that never got the
      // launch starts the thread then, and the stop follows it.
      if (task.result !== null && (task.status === "cancelled" || task.status === "interrupted"))
        yield* sendLaunch(launch).pipe(
          Effect.retry({
            schedule: followRetry,
            while: (error) => classifyPeerFailure(error).delegatedRelaunch === "transient",
          }),
          Effect.ignore,
        );
      const write = yield* recoverAnswer(launch, true);
      yield* write.pipe(Effect.retry(followRetry));
    }
    yield* forgetLaunch(taskId);
  });

  /** Resumes every launch a restart cut off, then follows its task. */
  const resumeLaunches = Effect.fn("RemoteDelegation.resumeLaunches")(function* () {
    let after = "";
    while (true) {
      const rows = yield* sql<{
        task_id: string;
        parent_thread_id: string;
        launch_json: string;
      }>`SELECT task_id, parent_thread_id, launch_json FROM pending_remote_launches
         WHERE task_id > ${after} ORDER BY task_id LIMIT ${PENDING_LAUNCH_PAGE}`;
      for (const row of rows) {
        const taskId = NodeId.make(row.task_id);
        if (launching.has(taskId)) continue;
        launching.add(taskId);
        const parentThreadId = ThreadId.make(row.parent_thread_id);
        yield* resumeLaunch(parentThreadId, taskId, row.launch_json).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(Effect.sync(() => launching.delete(taskId))),
          Effect.andThen(followOne(parentThreadId, taskId)),
          Effect.forkIn(followers),
        );
      }
      if (rows.length < PENDING_LAUNCH_PAGE) return;
      after = rows[rows.length - 1]!.task_id;
    }
  });

  // A failed read, of the project or of its repository from Git, says nothing about the repository,
  // so it fails the call: taken for no repository, it would ask for a target the thread does not
  // need, or start from the default branch instead.
  const parentIdentity = (projectId: ProjectId) =>
    projects.getWithRepositoryIdentity(projectId).pipe(
      Effect.map((project) =>
        Option.isNone(project) ? null : (project.value.repositoryIdentity ?? null),
      ),
      Effect.tapError((cause) =>
        Effect.logWarning("remote-delegation.project-read-failed", { projectId, cause }),
      ),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message:
              error._tag === "RepositoryIdentityLookupError"
                ? `Unable to read this thread's repository: ${error.message} Try again.`
                : "Unable to read this thread's project.",
          }),
      ),
    );

  /**
   * Where the task runs there: the project the caller named, the peer's own No project for a
   * thread in No project (it has no repository to match), else the peer's project with this
   * thread's repository, by its origin before its upstream.
   */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
    worktree: boolean,
  ) {
    if (requested !== undefined) {
      const target = { projectId: requested };
      if (!worktree) return { target };
      const identity = yield* parentIdentity(parentProjectId);
      if (identity === null) return { target, differentRepository: true };
      const there = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_project_read,
        environmentId,
        target,
      );
      const matchedRemote = matchedRemoteName(identity, there.repositoryIdentity);
      return { target, matchedRemote, differentRepository: matchedRemote === undefined };
    }
    if (yield* managedFolders.isScratchProject(parentProjectId))
      return { target: { scratch: true } } as const;
    const identity = yield* parentIdentity(parentProjectId);
    if (identity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const keys = repositoryKeysOf(identity);
    let matches: Array<
      Tool.Success<typeof ProjectToolkit.tools.t3_project_list>["projects"][number]
    > = [];
    let bestRank = Number.POSITIVE_INFINITY;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      for (const project of listed.projects) {
        const rank = repositoryMatchRank(identity, project.repositoryIdentity);
        if (rank === -1 || rank > bestRank) continue;
        if (rank < bestRank) matches = [];
        bestRank = rank;
        matches.push(project);
      }
      cursor = listed.nextCursor;
    }
    if (matches.length === 1) {
      const project = matches[0]!;
      return {
        target: { projectId: project.id },
        matchedRemote: worktree
          ? matchedRemoteName(identity, project.repositoryIdentity)
          : undefined,
      };
    }
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${keys.join(" or ")}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.readCapabilities(scope, environmentId);
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ??
      candidates.find(
        (provider) => provider.usageLimited !== true && provider.constraints.length === 0,
      ) ??
      candidates[0];
    if (chosen === undefined) {
      const available = providers
        .filter((provider) => provider.canRunChildTask)
        .map((provider) => `${provider.providerInstanceId} (${provider.driverKind})`)
        .join(", ");
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. Its instances that can: ${available || "none"}. Pass target.providerInstanceId; orchestrator_capabilities with this environmentId lists their models.`,
      });
    }
    return chosen.providerInstanceId;
  });

  /**
   * A new worktree there, from the commit this thread's checkout is on. Only a checkout with no
   * remote is sure the other machine cannot fetch it: a commit pushed only as a tag, or to a
   * branch not fetched here, is on no remote-tracking branch, so the machine there decides.
   */
  const parentCommitWorktree = Effect.fn("RemoteDelegation.parentCommitWorktree")(
    function* (parent: { readonly projectId: ProjectId; readonly worktreePath: string | null }) {
      const project = yield* projects.getById(parent.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = parent.worktreePath ?? project?.workspaceRoot;
      const unresolved = new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          'Isolation "worktree" in a linked environment branches from this thread\'s checkout commit, which could not be read. Omit isolation, or pass target.projectId and use t3_thread_launch with environmentId and a worktree workspaceStrategy.',
      });
      if (cwd === undefined) return yield* unresolved;
      const head = yield* git
        .resolveCommit({ cwd, revision: "HEAD" })
        .pipe(Effect.mapError(() => unresolved));
      const remotes = yield* git
        .execute({ operation: "RemoteDelegation.parentCommitWorktree", cwd, args: ["remote"] })
        .pipe(Effect.mapError(() => unresolved));
      if (remotes.stdout.trim() === "") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Commit ${head.commitSha} cannot reach the other environment: this thread's checkout has no Git remote. Add one and push the commit, or omit isolation to run in that project's checkout.`,
        });
      }
      return { type: "worktree", baseRef: head.commitSha, startFromOrigin: true } as const;
    },
  );

  /**
   * A key built from several parts, fixed in length: the caller's own key may already be at the
   * 256-character limit the forwarded tool's schema checks before the forwarder shortens it.
   * Equal parts give the same key, so a retry still finds its first result.
   */
  const composedKey = (...parts: ReadonlyArray<string>) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(parts))).pipe(
      Effect.map((hash) => Hex.encode(hash)),
      Effect.orDie,
    );

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, parent, input, { key, commandId }) {
      const taskId = derive.delegatedTaskNode({ commandId });
      const { target } = input;
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const namedDestinationModel =
        target.providerInstanceId !== undefined ||
        target.driverKind !== undefined ||
        target.model !== undefined;
      const quotaAuto =
        !namedDestinationModel &&
        input.auto !== false &&
        (input.auto === true || inherited.quotaAwareAuto === true);
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      // An alias can name another model on the other machine, so the parent's model goes there
      // by its slug here, and only that name carries the parent's options.
      const providers = yield* providerRegistry.getProviders;
      const parentProvider = providers.find(
        (provider) => provider.instanceId === inherited.instanceId,
      );
      const parentModel = advertisedSlug(parentProvider, inherited.model);
      const model = target.model ?? (instanceId === inherited.instanceId ? parentModel : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: `Pass target.model from orchestrator_capabilities with this environmentId (instance ${instanceId} there).`,
        });
      }
      // The merge would keep one of two values given for an option; the call names it instead.
      yield* requireOfferedOptions({ instanceId, model, options: target.options }, undefined);
      const inherits = instanceId === inherited.instanceId && model === parentModel;
      // Both sides are read as the parent's model runs them before the merge, as for a task here,
      // so a given effort keeps the Ultracode that an inherited legacy effort carries.
      const descriptors = inherits
        ? (parentProvider?.models.find((candidate) => candidate.slug === parentModel)?.capabilities
            ?.optionDescriptors ?? [])
        : [];
      const given = withLegacyOptionSelections(descriptors, target.options) ?? undefined;
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const selectionMode =
        parent.thread.runtimeMode !== "full-access"
          ? parent.thread.runtimeMode
          : link?.access === "full-access"
            ? "full-access"
            : "approval-required";
      const modeDescriptors = providerOptionDescriptors(
        providers.find((provider) => provider.instanceId === instanceId),
      );
      yield* refuseAgentModePick({
        callerRuntimeMode: selectionMode,
        picked: given,
        held: undefined,
        descriptors: modeDescriptors,
      });
      const inheritedOptions = inherits
        ? (withLegacyOptionSelections(descriptors, inherited.options) ?? undefined)
        : undefined;
      const options = overrideOptions(
        selectionMode === "full-access"
          ? inheritedOptions
          : withoutAgentModePicks(inheritedOptions, modeDescriptors),
        given,
      );
      // The other side checks the options against its own catalog: those the agent named must be
      // offered there, and inherited ones it does not offer are dropped, as for a task here.
      const inheritedOptionIds = (input.workflowParticipation ? [] : (options ?? []))
        .map((option) => option.id)
        .filter((id) => given?.some((option) => option.id === id) !== true);
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const worktree = input.isolation === "worktree";
      const commit = input.worktreeCommit;
      const worktreeTarget =
        commit === undefined
          ? undefined
          : {
              commit,
              environmentId: target.environmentId,
              ...(target.projectId === undefined ? {} : { projectId: target.projectId }),
            };
      const automaticBase =
        worktree && commit === undefined && target.projectId === undefined
          ? yield* parentCommitWorktree(parent.thread)
          : undefined;
      const where = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
        worktree,
      );
      const workspaceStrategy = !worktree
        ? undefined
        : commit !== undefined
          ? ({ type: "worktree", baseRef: commit, startFromOrigin: true } as const)
          : where.differentRepository
            ? ({ type: "worktree" } as const)
            : (automaticBase ?? (yield* parentCommitWorktree(parent.thread)));
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const title = input.title ?? parent.thread.title;
      const work = threadWork(input, parent.thread);
      const reviewRequestInfo = yield* reviewRequest(input);
      const review =
        reviewRequestInfo !== undefined && commit !== undefined
          ? { ...reviewRequestInfo, head: commit }
          : reviewRequestInfo;
      // A reviewer there of a pinned commit is told and asked what one here is, and the verdict
      // its first turn submits is recorded here for that commit.
      const reviewSubject =
        reviewRequestInfo !== undefined && commit !== undefined ? { head: commit } : undefined;
      const serverNote = reviewSubject === undefined ? "" : reviewRecordNote(reviewSubject);
      const task = taskPrompt(input) + serverNote;
      const verdictSchema =
        reviewSubject === undefined ? undefined : verdictRequest(reviewSubject, task);
      // The thread there is named here, from the same scope and key, so the task is recorded
      // before the launch: a crash or lost reply after the launch leaves a task whose follower
      // finds its thread, and one before it a task whose thread is gone, which the follower fails.
      // A JSON pair keeps the namespace apart from the key.
      const keyBytes = yield* encodeKeyPair([scope.requestNamespace, key]).pipe(
        Effect.map((encoded) => new TextEncoder().encode(encoded)),
        Effect.orDie,
      );
      const keyDigest = yield* digest.digest(Digest.sha256, keyBytes).pipe(Effect.orDie);
      const remoteThreadId = ThreadId.make(`remote-delegate:${Hex.encode(keyDigest)}`);
      const requestedChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: remoteThreadId,
        label: link?.label ?? target.environmentId,
        title,
      };
      let modelSelection: ModelSelection = {
        instanceId,
        model,
        ...(options === undefined ? {} : { options }),
      };
      // A confirmed quota-aware profile stands, so only a non-quota launch asks for the role's model.
      const role = delegatedTaskRolePreference(input);
      const delegatedTaskRole =
        role === undefined || quotaAuto
          ? undefined
          : {
              role,
              ...(target.options === undefined ? {} : { options: target.options }),
              ...(input.auto === false ? { auto: false as const } : {}),
            };
      // A peer that predates the repo cap counts every launch, so it may ignore these two.
      const ignorableLaunchArguments = [
        "workKey",
        "kind",
        "round",
        "matchedRemote",
        "capExemption",
        "delegatedRole",
        ...(target.options === undefined ? ["inheritedOptionIds"] : []),
        ...(input.role === undefined ? ["delegatedTaskRole"] : []),
      ];
      let driver = ProviderDriverKind.make("remote");
      let binding: QuotaProfileBinding | undefined;
      const clientRequestId = yield* composedKey("delegate", scope.thread.threadId, key);
      const delegatedFrom = {
        environmentId: hereId,
        threadId: parent.thread.id,
        title: parent.thread.title,
      };
      if (quotaAuto) {
        // An unreachable link is left to the preview call, which reports why.
        const peer = yield* links.resolve(target.environmentId).pipe(Effect.option);
        if (Option.isSome(peer) && peer.value.capabilities.quotaAwareAuto !== true)
          return yield* new OrchestratorMcpFailure({
            code: "auto_mode_unavailable",
            message: `${peer.value.link.label} runs an older T3.CodeShip that has no Auto. Update it, or name a model in target.`,
          });
        let seat: LinkedWorkflowSeat = {
          participant: { id: "delegate", ...(input.role ? { role: input.role } : {}) },
          assignments: [],
          excludedDrivers: [],
        };
        let dependents: readonly WorkflowDependent[] = [];
        const membership = input.workflowParticipation;
        if (membership) {
          const members = membership.declaredBy
            ? (yield* projections
                .getThreadRecords(scope.thread.threadId, ["subagents"], {
                  workflowDeclarationId: membership.declaredBy,
                })
                .pipe(
                  Effect.mapError(
                    () =>
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "Could not read the accepted workflow.",
                      }),
                  ),
                )).subagents
            : [];
          const rounds =
            membership.rounds ??
            members.find((m) => m.id === membership.declaredBy)?.workflowParticipation?.rounds;
          const roster = WorkflowRefusal.acceptedWorkflowRoster(members);
          const refusal = WorkflowRefusal.workflowParticipantRefusal({
            membership,
            rounds,
            roster,
            role: input.role ?? "general",
          });
          if (refusal)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: refusal.message,
            });
          const assigned = new Map(roster.map((entry) => [entry.participant, entry.driver]));
          const permitted = linkedWorkflowSeat(
            rounds!,
            membership.participant,
            new Map(roster.map((entry) => [entry.participant, entry])),
            target.environmentId,
            WorkflowRefusal.endedWorkflowParticipants(members),
          );
          if (!permitted)
            return yield* new OrchestratorMcpFailure({
              code: "target_required",
              message: WorkflowRefusal.workflowRefusal(
                "no_route",
                `Workflow participant "${membership.participant}" has no permitted route on the linked destination ${target.environmentId}. Its targets: ${WorkflowRefusal.workflowTargetsText(workflowParticipant(rounds!, membership.participant)!, assigned)}.`,
                roster,
              ).message,
            });
          dependents = permitted.dependents;
          seat = input.role
            ? {
                ...permitted.seat,
                participant: { ...permitted.seat.participant, role: input.role },
              }
            : permitted.seat;
        }
        const preview = yield* forwarding.call(
          scope,
          ProjectToolkit.tools.t3_thread_launch,
          target.environmentId,
          {
            ...where.target,
            ...work,
            title: input.title ?? parent.thread.title,
            launchId: remoteThreadId,
            delegatedFrom,
            clientRequestId,
            ...(runtimeMode ? { runtimeMode } : {}),
            ...(interactionMode ? { interactionMode } : {}),
            ...(workspaceStrategy ? { workspaceStrategy } : {}),
            ...(commit === undefined ? {} : { requiredWorktreeCommit: commit }),
            ...(commit === undefined || where.matchedRemote === undefined
              ? {}
              : { matchedRemote: where.matchedRemote }),
            auto: {
              quotaAware: "preview",
              seat,
              ...(target.options ? { options: target.options } : {}),
            },
          },
          { ignorableArguments: ["workKey", "kind", "round"] },
        );
        const observed = preview.quotaBinding;
        if (
          !observed ||
          observed.role !== seat.participant.role ||
          preview.threadId !== remoteThreadId ||
          preview.runId !== null ||
          preview.status !== null ||
          preview.modelSelection.quotaAwareAuto
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message:
              "The linked destination could not verify a permitted quota-aware Auto profile before launch.",
          });
        }
        const offered = `The linked destination offered ${observed.driver} ${preview.modelSelection.instanceId}/${preview.modelSelection.model}`;
        const misses = WorkflowRefusal.workflowChoiceMisses(
          seat.participant,
          { driver: observed.driver, selection: preview.modelSelection },
          new Map(seat.assignments),
        );
        const refused =
          WorkflowRefusal.linkedOfferDriverRefusal(
            offered,
            seat.participant.id,
            observed.driver,
            seat.excludedDrivers,
            dependents,
          )?.message ??
          (misses !== undefined
            ? WorkflowRefusal.workflowRefusal(
                "target_mismatch",
                `${offered}, outside workflow participant "${seat.participant.id}"'s permitted choices. Targets: ${misses}.`,
              ).message
            : !workflowTargetOptionsMatch(target.options ?? [], preview.modelSelection.options)
              ? `${offered}, without the requested target.options.`
              : undefined);
        if (refused !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: refused,
          });
        binding = observed;
        driver = observed.driver;
        modelSelection = preview.modelSelection;
      } else if (input.workflowParticipation) {
        const workflowProvider = (yield* forwarding.readCapabilities(
          scope,
          target.environmentId,
        )).providers.find((p) => p.providerInstanceId === instanceId);
        if (!workflowProvider)
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: "The destination could not confirm this workflow participant's provider.",
          });
        driver = workflowProvider.driverKind;
      }
      const dispatchRecord = () =>
        threads.dispatch({
          type: "delegated_task.remote.request",
          ...(input.workKey === undefined ? {} : { workKey: input.workKey }),
          ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
          ...(input.workflowParticipation
            ? {
                workflowParticipation: input.workflowParticipation,
                ...(input.role ? { role: input.role } : {}),
              }
            : {}),
          commandId,
          parentThreadId: scope.thread.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.nodeId,
          task,
          ...(input.title === undefined ? {} : { title: input.title }),
          // The driver runs there; this side only labels the task with it.
          driver,
          modelSelection,
          remoteChild: requestedChild,
          completionWake: input.mode === "wait" ? "settled_only" : "always",
          ...(review === undefined ? {} : { review }),
          ...(reviewSubject === undefined
            ? {}
            : { reviewEvidence: { subject: reviewSubject, serverNote } }),
          ...(worktreeTarget === undefined ? {} : { worktreeTarget }),
          // Recorded here only: the remote launch must not match that machine's unrelated threads.
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
        });
      const record = retryOnItemDelegateLimit(
        { reconcileUnstartedItemTasks },
        scope,
        input.capExemption,
        dispatchRecord,
      ).pipe(
        Effect.catch((cause) =>
          cause._tag === "OrchestratorReviewRoundLimitError"
            ? Effect.fail(reviewRoundLimitFailure(cause))
            : Effect.logWarning("remote-delegation.record-failed", {
                parentThreadId: scope.thread.threadId,
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: [
                        "Unable to record the delegated task.",
                        userFacingDispatchErrorMessage(cause),
                      ]
                        .filter((part) => part !== undefined)
                        .join(" "),
                    }),
                  ),
                ),
              ),
        ),
      );
      // Before it follows, the follower resends a launch whose answer was lost, then retries any
      // owed write. A cancelled task may owe a stop even when the launch's reply is unreadable.
      const relaunch = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const owed = yield* Ref.make<
        Effect.Effect<
          void,
          | Effect.Error<ReturnType<typeof complete>>
          | Effect.Error<ReturnType<typeof stopAfterLaunch>>
        >
      >(Effect.void);
      // The first committed command alone sends the launch. Overlapping calls can both finish preflight.
      return yield* Effect.acquireUseRelease(
        record,
        (recorded) =>
          Effect.gen(function* () {
            const stored = recorded.storedEvents.find(
              ({ event }) => event.type === "subagent.updated" && event.payload.id === taskId,
            );
            const accepted =
              stored?.event.type === "subagent.updated" ? stored.event.payload : undefined;
            if (recorded.replayed) {
              if (
                accepted?.worktreeTarget?.commit !== worktreeTarget?.commit ||
                accepted?.worktreeTarget?.projectId !== worktreeTarget?.projectId ||
                accepted?.worktreeTarget?.environmentId !== worktreeTarget?.environmentId
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: WORKTREE_TARGET_REUSED_MESSAGE,
                });
              }
              return { taskId };
            }
            const remoteChild = accepted?.remoteChild;
            if (
              accepted === undefined ||
              remoteChild === undefined ||
              remoteChild.threadId !== remoteThreadId ||
              remoteChild.environmentId !== target.environmentId
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "The delegated task was not recorded.",
              });
            }
            const launch: RemoteLaunch = {
              scope,
              taskId,
              commandId,
              remoteChild,
              arguments: {
                ...where.target,
                ...work,
                ...(where.matchedRemote === undefined
                  ? {}
                  : { matchedRemote: where.matchedRemote }),
                title,
                ...(binding
                  ? {
                      auto: {
                        quotaAware: "confirm" as const,
                        selection: modelSelection,
                        binding,
                      },
                    }
                  : { modelSelection, inheritedOptionIds }),
                ...(delegatedTaskRole === undefined ? {} : { delegatedTaskRole }),
                ...(runtimeMode === undefined ? {} : { runtimeMode }),
                ...(interactionMode === undefined ? {} : { interactionMode }),
                ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
                // Required argument so an older peer cannot silently choose another base.
                ...(commit === undefined ? {} : { requiredWorktreeCommit: commit }),
                // Also required, so a peer that cannot report the reviewer's turn starts nothing.
                ...(verdictSchema === undefined || commit === undefined
                  ? {}
                  : {
                      outputSchema: verdictSchema,
                      reviewHead: commit,
                      requireReviewSetup: true as const,
                    }),
                message:
                  commit === undefined || reviewSubject !== undefined
                    ? task
                    : `${task}\n\n[T3 worktree] Your checkout was created at commit ${commit}.`,
                clientRequestId,
                launchId: remoteThreadId,
                ...(input.capExemption === undefined ? {} : { capExemption: input.capExemption }),
                ...(input.role === undefined ? {} : { delegatedRole: input.role }),
                // The thread there shows it is this thread's subagent, with a way back.
                delegatedFrom,
              },
              // An old peer must advertise support for a named role or explicitly chosen options.
              ignorableArguments: ignorableLaunchArguments,
              // A resend after the parent moved on still serves the demand it was accepted for.
              demandId: accepted.demandId ?? null,
            };
            const started = (launched: LaunchReply) =>
              attachRun(launch, launched).pipe(
                Effect.andThen(Ref.set(owed, stopAfterLaunch(launch))),
              );
            // Nothing is left there to follow. A failure write that did not happen is owed, so the
            // follower's fiber retries it before it follows.
            const failHere = (error: OrchestratorMcpFailure, refusedBeforeStart = false) => {
              const write = complete(
                scope.thread.threadId,
                taskId,
                "failed",
                `The task could not be started in ${remoteChild.label}: ${error.message}`,
                "stopped",
                undefined,
                undefined,
                refusedBeforeStart ? { refusedBeforeStart: true } : undefined,
              );
              return write.pipe(
                Effect.tapError(() => Ref.set(owed, write)),
                Effect.ignoreCause({ log: true }),
              );
            };
            // A launch refused there may still have left its thread, so the task stays on record
            // and is followed while something is there; only `never_created` proves nothing started.
            const notStarted = (error: PeerRefused) =>
              stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
                Effect.as("stopped" as const),
                Effect.catch((stopError) =>
                  Effect.succeed(
                    isPeerThreadNeverCreated(stopError)
                      ? ("never_created" as const)
                      : isPeerRefused(stopError) && stopError.code === "thread_not_found"
                        ? ("gone" as const)
                        : ("unknown" as const),
                  ),
                ),
                Effect.flatMap((outcome) =>
                  outcome === "unknown"
                    ? Effect.void
                    : failHere(error, outcome === "never_created"),
                ),
                Effect.ignoreCause({ log: true }),
              );
            const recover = (resend: boolean) =>
              Ref.set(
                relaunch,
                recoverAnswer(launch, resend).pipe(Effect.flatMap((write) => Ref.set(owed, write))),
              );
            launching.add(taskId);
            yield* rememberLaunch(launch).pipe(Effect.tapError((error) => failHere(error, true)));
            // A send cut short here is sent again before the follower follows.
            yield* recover(true);
            const first = yield* Effect.result(sendLaunch(launch));
            if (Result.isSuccess(first)) {
              yield* Ref.set(relaunch, Effect.void);
              yield* started(first.success);
              return { taskId };
            }
            const policy = classifyPeerFailure(first.failure);
            if (!policy.postDispatchOutcomeUnknown) {
              yield* Ref.set(relaunch, Effect.void);
              if (isPeerRefused(first.failure)) yield* notStarted(first.failure);
              else yield* failHere(first.failure, first.failure.executed === "no");
              return yield* first.failure;
            }
            yield* recover(policy.delegatedRelaunch === "transient");
            return { taskId };
          }),
        (recorded) =>
          recorded.replayed
            ? Effect.void
            : // A disconnect can interrupt the first sender after acceptance. Its recorded task still needs its follower.
              Ref.get(relaunch).pipe(
                Effect.flatten,
                Effect.andThen(Ref.get(owed).pipe(Effect.flatten, Effect.retry(followRetry))),
                Effect.andThen(forgetLaunch(taskId)),
                Effect.ignoreCause({ log: true }),
                Effect.ensuring(Effect.sync(() => launching.delete(taskId))),
                Effect.andThen(followOne(scope.thread.threadId, taskId)),
                Effect.forkIn(followers),
              ),
      );
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: finished.modelSelection ?? {
            instanceId: finished.providerInstanceId,
            model: finished.model,
          },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          completionWake: "always",
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.replacedByTaskId === undefined,
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      return { ...sent, taskId };
    },
  );

  /**
   * Completes `task` here with its thread there's final state, each attempt its own command.
   * A report the task already holds records nothing and succeeds, so any failure is a write
   * that did not happen, and its caller retries it.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    stopKey?: string,
    reported: {
      readonly executedModel?: string | undefined;
      readonly openingTurn?: OrchestrationV2OpeningTurn | undefined;
      readonly refusedBeforeStart?: true | undefined;
    } = {},
  ) {
    const { executedModel, openingTurn, refusedBeforeStart } = reported;
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(stopKey === undefined ? {} : { stopKey }),
        ...(executedModel === undefined ? {} : { executedModel }),
        ...(openingTurn === undefined ? {} : { openingTurn }),
        ...(refusedBeforeStart === undefined ? {} : { refusedBeforeStart }),
      })
      .pipe(Effect.asVoid);
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (each cancel its
   * own, which the follower sends again while it is owed; the follower's own are numbered), and
   * each is recorded there once however often it is sent.
   */
  const stopThere = Effect.fn("RemoteDelegation.stopThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) {
    yield* forwarding.interruptThread(scope, remote.environmentId, {
      threadId: remote.threadId,
      stop: true,
      ...(reason === undefined ? {} : { reason }),
      clientRequestId: yield* composedKey("stop", key, remote.threadId),
    });
  });

  const readWholeText = Effect.fn("RemoteDelegation.readWholeText")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    item: OrchestratorMcpThreadTimelineItem,
  ) {
    let text = item.text ?? "";
    let textOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: item.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return text;
  });

  /**
   * The last reply with text `runId` gave on the task's thread there (a message or a
   * proposed plan), which is its result, read whole however long it is. A failed run
   * prefers its error from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    interface ReplyScan {
      readonly reply: OrchestratorMcpThreadTimelineItem | undefined;
      readonly undecided: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
    }
    // A blank reply is no reply, as for a task here. A text cut short can look blank, so the
    // replies after the last one shown with text stay undecided until read whole.
    const scanReplies = (
      from: ReplyScan,
      items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
    ): ReplyScan => {
      let reply = from.reply;
      const undecided = [...from.undecided];
      for (const item of items) {
        if (!replyTypes.includes(item.type) || (runId !== null && item.runId !== runId)) continue;
        if ((item.text ?? "").trim().length > 0) {
          reply = item;
          undecided.length = 0;
        } else if (item.textTruncated) undecided.push(item);
      }
      return { reply, undecided };
    };
    let replies: ReplyScan = { reply: undefined, undecided: [] };
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let wholePageItems = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    let hasCheckout = false;
    while (true) {
      // Keep the first and expected final activity pages whole; a result on a middle page then
      // needs an extra text read. A whole page ends at the result budget, so the last one read
      // whole is the measure of whether the rest fits in one.
      const truncated = failed && remainingItems > wholePageItems;
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: truncated ? 1 : 20_000,
        afterPosition,
      });
      if (!truncated) wholePageItems = read.items.length;
      hasCheckout ||= !!read.thread.worktreePath && read.thread.latestRunId === runId;
      run ??= read.recentRuns?.find((candidate) => candidate.runId === runId);
      replies = scanReplies(replies, read.items);
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        let tailPosition: number | null = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          // Read on to the end: the result budget can end a tail read early.
          let tailReplies: ReplyScan = { reply: undefined, undecided: [] };
          while (tailPosition !== null) {
            const tail: OrchestratorMcpThreadReadResult = yield* forwarding.readThread(
              scope,
              remote.environmentId,
              {
                threadId: remote.threadId,
                view: "messages",
                limit: 100,
                maxCharsPerItem: 20_000,
                afterPosition: tailPosition,
              },
            );
            tailReplies = scanReplies(tailReplies, tail.items);
            tailPosition = tail.hasMore ? tail.nextPosition : null;
          }
          if (tailReplies.reply !== undefined) {
            replies = tailReplies;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    const describe = (text: string) => ({
      hasCheckout,
      reply: text,
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel: run?.executedModel ?? undefined,
    });
    if (error !== undefined) return describe(yield* readWholeText(scope, remote, error));
    for (const item of replies.undecided.toReversed()) {
      const text = yield* readWholeText(scope, remote, item);
      if (text.trim().length > 0) return describe(text);
    }
    return replies.reply === undefined
      ? {
          reply: undefined,
          text: undefined,
          executedModel: run?.executedModel ?? undefined,
          hasCheckout,
        }
      : describe(yield* readWholeText(scope, remote, replies.reply));
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** Each task's settle there in progress, given up by `giveUpSettle`. */
  const settling = new Map<NodeId, Deferred.Deferred<void>>();

  /**
   * Ends the task's settle there for a Stop or cancel here, which its follower then sends
   * there: a settle request already sent decides first, and a read or a back-off is cut short.
   */
  const giveUpSettle = (taskId: NodeId) =>
    Effect.suspend(() => {
      const givenUp = settling.get(taskId);
      return givenUp === undefined ? Effect.void : Deferred.succeed(givenUp, undefined);
    });

  const forgetReceipt = (taskId: NodeId, receipt: string) =>
    sql`DELETE FROM pending_delegate_result_receipts WHERE task_id=${taskId} AND receipt=${receipt}`;

  const received = (
    taskId: NodeId,
    runId: RunId,
    receipt: string,
    thread: OrchestratorMcpThreadDetail,
  ) => {
    const delivery = thread.delegateResultDelivery;
    if (
      (delivery?.confirmed && delivery.runId === runId) ||
      thread.latestRunId !== runId ||
      !thread.worktreePath
    )
      return forgetReceipt(taskId, receipt).pipe(Effect.asVoid);
    return Effect.logDebug("Linked checkout confirmation still pending", { taskId, runId });
  };

  // Replaying a receipt must never settle or message a thread. Recheck the exact saved result,
  // including any model note added for the parent, before resending the peer-visible digest.
  const replayReceipts = Effect.fn("RemoteDelegation.replayReceipts")(function* () {
    const rows = yield* sql<{
      task_id: string;
      parent_thread_id: string;
      child_thread_id: string;
      environment_id: string;
      run_id: string;
      receipt: string;
      saved_result: string;
    }>`SELECT p.* FROM pending_delegate_result_receipts p
       JOIN orchestration_v2_projection_subagents s ON s.subagent_id=p.task_id AND s.thread_id=p.parent_thread_id
       JOIN orchestration_v2_projection_threads t ON t.thread_id=p.parent_thread_id
       WHERE s.origin='app_owned' AND s.status='completed' AND t.deleted_at IS NULL
       ORDER BY p.attempted_at, p.task_id LIMIT 64`;
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const taskId = NodeId.make(row.task_id);
          const parentThreadId = ThreadId.make(row.parent_thread_id);
          if (settling.has(taskId)) return;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`UPDATE pending_delegate_result_receipts SET attempted_at=${now}
            WHERE task_id=${taskId} AND receipt=${row.receipt}`;
          const { thread, task } = yield* readTask(parentThreadId, taskId);
          const remote = task?.remoteChild;
          if (
            !remote?.runId ||
            remote.stoppedThere !== true ||
            remote.stopCount ||
            remote.stopKey ||
            remote.environmentId !== row.environment_id ||
            remote.threadId !== row.child_thread_id ||
            remote.runId !== row.run_id ||
            task?.status !== "completed" ||
            task.result === null ||
            pendingResultBinding(
              hereId,
              parentThreadId,
              taskId,
              remote,
              row.receipt,
              task.result,
            ) !== row.saved_result
          ) {
            yield* forgetReceipt(taskId, row.receipt);
            return;
          }
          const scope = followScope(
            { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
            remote,
          );
          const response = yield* Effect.result(readForConfirmation(scope, remote, row.receipt));
          if (Result.isSuccess(response)) {
            yield* received(taskId, remote.runId, row.receipt, response.success.thread);
          } else {
            if (isFinal(response.failure)) yield* forgetReceipt(taskId, row.receipt);
            yield* Effect.logDebug("Could not confirm a linked checkout", {
              taskId,
              code: response.failure.code,
            });
          }
        }).pipe(Effect.ignoreCause({ log: true })),
      { concurrency: 2, discard: true },
    );
  });

  const readForConfirmation = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    receipt?: string,
  ) =>
    forwarding.readThread(
      scope,
      remote.environmentId,
      {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 1,
        maxCharsPerItem: 1,
      },
      receipt,
    );

  /**
   * Settles a task's thread there once the task here holds its run's result, so a finished
   * helper leaves that machine's active list. Each attempt settles only while the thread still
   * rests on `runId`, so a settle whose answer was lost, or a message there since, ends the
   * retries; so does a cancel or Stop here, which then owns the thread there instead.
   */
  const settleThere = Effect.fn("RemoteDelegation.settleThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    parentThreadId: ThreadId,
    taskId: NodeId,
    runId: RunId,
    result: {
      readonly reply: string | undefined;
      readonly text: string | undefined;
      readonly hasCheckout: boolean;
    },
  ) {
    const givenUp = yield* Deferred.make<void>();
    const sending = yield* Semaphore.make(1);
    yield* Effect.suspend(() => {
      // Published before the task is read, so a stop owed after that read still gives it up.
      settling.set(taskId, givenUp);
      return readTask(parentThreadId, taskId);
    }).pipe(
      Effect.flatMap(({ task }) => {
        if (task?.status !== "completed" || task.remoteChild?.stoppedThere !== true)
          return Effect.void;
        // A stop or competing completion can win before this read. Confirm only the saved reply
        // from the run this task actually launched, never a fallback summary or a later turn.
        const receipt =
          task.result === result.text &&
          result.reply?.trim() &&
          task.remoteChild.environmentId === remote.environmentId &&
          task.remoteChild.threadId === remote.threadId &&
          task.remoteChild.runId === runId
            ? delegateResultReceipt(hereId, parentThreadId, remote.threadId, runId, result.reply)
            : undefined;
        // This read already follows durable storage. Losing the optional header must never
        // turn an acknowledgement into a second settlement of a reopened thread.
        return readForConfirmation(scope, remote, receipt).pipe(
          Effect.tap(({ thread }) =>
            receipt && result.hasCheckout
              ? received(taskId, runId, receipt, thread).pipe(Effect.ignoreCause({ log: true }))
              : Effect.void,
          ),
          Effect.flatMap(({ thread }) =>
            restsOn(thread, runId)
              ? sending.withPermits(1)(
                  forwarding.settleThread(scope, remote.environmentId, remote.threadId),
                )
              : Effect.void,
          ),
          Effect.retry({
            schedule: settleRetry,
            while: (error) =>
              isModeRefusal(error)
                ? false
                : finalReason(parentThreadId, taskId, error).pipe(
                    Effect.map((reason) => reason === undefined),
                  ),
          }),
          Effect.catch((error) =>
            Effect.logWarning(
              "A linked environment kept a finished delegated task's thread active",
              { taskId, reason: error.message },
            ),
          ),
          // Given up, it waits for a settle request already sent and keeps the permit,
          // so no settle reaches there after the stop.
          Effect.raceFirst(Deferred.await(givenUp).pipe(Effect.andThen(sending.take(1)))),
        );
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (settling.get(taskId) === givenUp) settling.delete(taskId);
        }),
      ),
    );
  });

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (parentThreadId: ThreadId, taskId: NodeId): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId).pipe(
        Effect.tap(noDefect),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
            return true;
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.repeat({ while: (done) => !done }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key =
          remote.stopKey ?? (remote.runId === undefined ? count : `${count}:${remote.runId}`);
        yield* stopThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const waited = yield* forwarding
      .waitForThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        ...(remote.runId === undefined ? {} : { runId: remote.runId }),
        timeoutMs: FOLLOW_WAIT_MS,
        // A thread there whose run ended may still be waiting on its own
        // tasks to wake it for the answer, which a task here waits for too.
        // An older peer ignores this and reports the run alone.
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.raceFirst(taskEnded(parentThreadId, taskId, sequence)));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.timedOut) return false;
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A later run's answer there may be another open follow-up's, or its restart, which no run id
    // here names; concurrent sends may record here out of their order there. Then this task's
    // answer is its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      ));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    const result =
      waited.abort &&
      resultRun.runId !== null &&
      resultRun.runId === (waited.resultRun?.runId ?? waited.runId)
        ? {
            // A guard report is generated here and cannot acknowledge a reply from the peer.
            reply: undefined,
            hasCheckout: false,
            text: runAbortReport(
              remote.threadId,
              resultRun.runId,
              waited.abort,
              remote.environmentId,
            ),
            executedModel: undefined,
          }
        : yield* lastReply(
            scope,
            remote,
            resultRun.runId,
            resultRun.status === "failed",
            resultRun.status === "completed",
          );
    // A pinned review's verdict counts only from the run its launch started, as its one turn, on
    // the instruction sent from here.
    const opening = waited.openingTurn;
    const openingTurn =
      opening !== undefined &&
      resultRun.runId === remote.runId &&
      (waited.resultRun?.runId ?? waited.runId) === remote.runId &&
      opening.instructionSha256 === instructionDigest(task.prompt)
        ? {
            reviewer: opening.reviewer,
            ...(opening.submitted === undefined ? {} : { submitted: opening.submitted }),
          }
        : undefined;
    if (
      result.hasCheckout &&
      resultRun.status === "completed" &&
      resultRun.runId &&
      resultRun.runId === remote.runId &&
      result.reply?.trim() &&
      result.text
    ) {
      // Write ahead of complete(): a shutdown after saving the result leaves no open follower.
      // This row alone is never evidence that completion succeeded.
      const receipt = delegateResultReceipt(
        hereId,
        parentThreadId,
        remote.threadId,
        resultRun.runId,
        result.reply,
      );
      const saved = pendingResultBinding(
        hereId,
        parentThreadId,
        taskId,
        remote,
        receipt,
        result.text,
      );
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO pending_delegate_result_receipts
        (task_id, parent_thread_id, environment_id, child_thread_id, run_id, receipt, saved_result, attempted_at)
        SELECT ${taskId}, ${parentThreadId}, ${remote.environmentId}, ${remote.threadId}, ${resultRun.runId},
               ${receipt}, ${saved}, ${now}
        FROM orchestration_v2_projection_subagents
        WHERE subagent_id=${taskId} AND thread_id=${parentThreadId} AND json_type(payload_json, '$.result')='null'
        ON CONFLICT(task_id) DO UPDATE SET receipt=excluded.receipt, saved_result=excluded.saved_result,
          attempted_at=excluded.attempted_at`;
    }
    yield* complete(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      result.text ??
        (waited.restartCutBeforeStart &&
        resultRun.status === "cancelled" &&
        resultRun.runId === (waited.resultRun?.runId ?? waited.runId)
          ? RESTART_BEFORE_START_REPORT
          : noReply),
      "ran-out",
      undefined,
      undefined,
      {
        executedModel: result.executedModel,
        openingTurn,
      },
    );
    if (resultRun.status === "completed") {
      yield* settleThere(scope, remote, parentThreadId, taskId, resultRun.runId, result);
    }
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<NodeId, { again: boolean }>();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (parentThreadId: ThreadId, taskId: NodeId) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const state = { again: false };
      following.set(taskId, state);
      return follow(parentThreadId, taskId).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  /** A cancel whose write here did not happen fails, so its caller can send it again. */
  const cancelNotRecorded =
    (taskId: NodeId) =>
    <A, E>(write: Effect.Effect<A, E>) =>
      write.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        // The result stands, and its thread there owes this cancel's stop, which the follower
        // sends after any settle request it already sent there, as for a Stop here. Under this
        // cancel's key, a retry of a cancel that already stopped it there stops nothing newer.
        yield* threads
          .dispatch({
            type: "delegated_task.remote.stop",
            commandId: CommandId.make(`command:remote-task-stop:${task.id}:${key}`),
            parentThreadId: task.threadId,
            taskId: task.id,
            stopKey: key,
          })
          .pipe(cancelNotRecorded(task.id));
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const { reason } = input;
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopThere(
        followScope(scope.thread, remote),
        remote,
        key,
        reason,
      ).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
        // Its stop may have reached there with only the answer lost, so the follower sends it again.
        unstopped === undefined ? undefined : key,
      ).pipe(cancelNotRecorded(task.id));
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns?.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const parkedWork = Effect.fn("RemoteDelegation.parkedWork")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote === undefined) return undefined;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
        undefined,
        Duration.seconds(5),
      );
      return read.thread.settled && read.thread.settledReason === "parked"
        ? read.thread.parkedWork
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop or cancel here that owes its
        // thread there a stop starts it again, or ends the settle it still waits on.
        // Started before the scan below; a Stop that slips between the two stays
        // owed for the next start.
        yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? giveUpSettle(event.payload.id).pipe(
                Effect.andThen(followOne(event.threadId, event.payload.id)),
                Effect.forkIn(followers),
              )
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        yield* replayReceipts().pipe(
          Effect.ignoreCause({ log: true }),
          Effect.repeat(Schedule.spaced("30 minutes")),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        // A launch still on its way there would read as a thread gone there, which fails its task.
        yield* resumeLaunches().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("remote-delegation.resume-launches-failed", { cause }),
          ),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          open.filter(({ taskId }) => !launching.has(taskId)),
          ({ parentThreadId, taskId }) => followOne(parentThreadId, taskId),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  const reconcileUnstartedItemTasks: RemoteDelegation["Service"]["reconcileUnstartedItemTasks"] =
    Effect.fn("RemoteDelegation.reconcileUnstartedItemTasks")(function* (scope, workKey) {
      if (yield* links.enabled) {
        const candidates = yield* sql<{
          readonly taskId: string;
          readonly parentThreadId: string;
          readonly environmentId: string | null;
          readonly remoteThreadId: string | null;
        }>`
          SELECT
            a.subagent_id AS taskId,
            a.thread_id AS parentThreadId,
            a.payload_json ->> '$.remoteChild.environmentId' AS environmentId,
            a.payload_json ->> '$.remoteChild.threadId' AS remoteThreadId
          FROM orchestration_v2_projection_subagents AS a
          WHERE CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.workKey') END = ${workKey}
            AND CASE WHEN json_valid(a.payload_json) THEN json_type(a.payload_json, '$.refusedBeforeStart') END IS NOT 'true'
            AND a.origin = 'app_owned'
            AND a.status = 'failed'
            AND a.child_thread_id IS NULL
            AND json_valid(a.payload_json)
            AND json_type(a.payload_json, '$.result') = 'text'
            AND json_type(a.payload_json, '$.remoteChild') = 'object'
            AND json_extract(a.payload_json, '$.remoteChild.runId') IS NULL
            AND json_type(a.payload_json, '$.remoteChild.stoppedThere') = 'true'
            AND json_extract(a.payload_json, '$.remoteChild.stopCount') IS NULL
            AND json_extract(a.payload_json, '$.remoteChild.stopKey') IS NULL
            AND json_extract(a.payload_json, '$.executedModel') IS NULL
            AND json_extract(a.payload_json, '$.review.outcome') IS NULL
        `.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.reconcile-query-failed", { workKey, cause }),
          ),
          Effect.orElseSucceed(() => []),
        );
        if (candidates.length > 0) {
          const confirmed = yield* Effect.forEach(
            candidates,
            (candidate) => {
              const taskId = NodeId.make(candidate.taskId);
              if (
                launching.has(taskId) ||
                candidate.environmentId === null ||
                candidate.remoteThreadId === null
              ) {
                return Effect.succeed(false);
              }
              const parentThreadId = ThreadId.make(candidate.parentThreadId);
              const environmentId = EnvironmentId.make(candidate.environmentId);
              const remoteThreadId = ThreadId.make(candidate.remoteThreadId);
              return forwarding
                .readThread(scope, environmentId, {
                  threadId: remoteThreadId,
                  limit: 1,
                  maxCharsPerItem: 1,
                })
                .pipe(
                  Effect.as(false),
                  Effect.catch((error) =>
                    !isPeerThreadNeverCreated(error)
                      ? Effect.succeed(false)
                      : threads
                          .dispatch({
                            type: "delegated_task.remote.confirm-unstarted",
                            commandId: CommandId.make(
                              `command:remote-task-confirm-unstarted:${taskId}`,
                            ),
                            parentThreadId,
                            taskId,
                          })
                          .pipe(
                            Effect.map((res) => res.storedEvents.length > 0),
                            Effect.tapError((cause) =>
                              Effect.logWarning("remote-delegation.confirm-unstarted-failed", {
                                workKey,
                                taskId,
                                cause,
                              }),
                            ),
                            Effect.orElseSucceed(() => false),
                          ),
                  ),
                );
            },
            { concurrency: 4 },
          );
          if (confirmed.some(Boolean)) return true;
        }
      }
      return yield* projections.itemDelegateLimitReached(workKey).pipe(
        Effect.map((reached) => !reached),
        Effect.orElseSucceed(() => false),
      );
    });

  return RemoteDelegation.of({
    delegate,
    followUp,
    cancel,
    runStatus,
    parkedWork,
    reconcileUnstartedItemTasks,
    start,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

/**
 * Whether a task's thread there still rests on the run that gave its result: no later run,
 * queued message or unanswered question, which settling would hide or cancel.
 */
const restsOn = (thread: OrchestratorMcpThreadDetail, runId: RunId | null) =>
  thread.latestRunId === runId &&
  thread.activeRunId === null &&
  thread.pendingRequestCount === 0 &&
  !thread.settled &&
  !thread.archived;

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
