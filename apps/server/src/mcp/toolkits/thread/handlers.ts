import {
  type CommandId,
  type RuntimeRequestId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpCommandReceipt,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  type ThreadIntent,
  isNonImplementationTag,
  passiveIntentOf,
  passiveIntentOfTag,
} from "@t3tools/contracts/repoCap";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  scopedRequestKey,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { withRepoSlotOrUserRequest } from "../../../peer/RepoCapUserRequest.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as RepoConcurrencyAdmission from "../../../peer/RepoConcurrencyAdmission.ts";
import { isNonImplementationThread, runsGitWrite } from "../../../peer/ThreadIntent.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { repoCapQueueHeldMessage } from "../../../orchestration-v2/Orchestrator.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";
import { SettlementRequests } from "../../../peer/SettlementRequests.ts";
import * as CommandRunner from "../../../commandRunner/CommandRunner.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as CheckpointStore from "../../../checkpointing/CheckpointStore.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import { settleRefusals, type SettleGateUnmergedWork } from "../../settleGate.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2ServerCommand,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const intentOfThread = (
  thread: Pick<OrchestrationV2AppThread, "tags" | "reviewAssignment" | "interactionMode">,
): ThreadIntent =>
  thread.reviewAssignment !== undefined
    ? "review"
    : ((thread.tags ?? []).map(passiveIntentOfTag).find((intent) => intent !== undefined) ??
      (thread.interactionMode === "plan" ? "plan" : "implementation"));

const threadConfiguration = (thread: OrchestrationV2AppThread) => ({
  threadId: thread.id,
  modelSelection: thread.modelSelection,
  runtimeMode: thread.runtimeMode,
  interactionMode: thread.interactionMode,
  intent: intentOfThread(thread),
});

/** Retags the thread for `intent`; leaving every passive intent takes a repository slot. */
const setThreadIntent = Effect.fn("mcp.setThreadIntent")(function* (input: {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly caller: OrchestrationV2ThreadShell | undefined;
  readonly thread: OrchestrationV2AppThread;
  readonly intent: ThreadIntent;
}) {
  const { threads, caller, thread } = input;
  if (thread.reviewAssignment !== undefined && input.intent !== "review")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A review assignment's thread stays a review; launch another thread instead.",
    });
  const target = passiveIntentOf(input.intent);
  const tags = thread.tags ?? [];
  // The new tag goes on first, so a passive-to-passive switch never passes through implementation.
  const changes = [
    ...(target === undefined || tags.some((tag) => passiveIntentOfTag(tag) === target)
      ? []
      : [{ tag: target, tagged: true }]),
    ...tags
      // A delegate's role tag goes with any intent change, so a general or test delegate can implement.
      .filter((tag) => {
        const intent = passiveIntentOfTag(tag);
        return intent === undefined ? isNonImplementationTag(tag) : intent !== target;
      })
      .map((tag) => ({ tag, tagged: false })),
  ];
  const retagged = {
    ...thread,
    tags: [
      ...tags.filter((tag) => !changes.some((change) => change.tag === tag)),
      ...changes.filter((change) => change.tagged).map((change) => change.tag),
    ],
  };
  if (target === undefined && isNonImplementationThread(retagged))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Plan mode holds no repository slot; leave plan mode to implement.",
    });
  if (changes.length === 0) return undefined;
  const apply = Effect.gen(function* () {
    let sequence: number | undefined;
    for (const change of changes) {
      sequence = (yield* threads
        .dispatch({
          type: "thread.tag.set",
          commandId: yield* newCommandId(),
          threadId: thread.id,
          ...change,
        })
        .pipe(Effect.mapError(dispatchFailure))).sequence;
    }
    return sequence;
  });
  if (!isNonImplementationThread(thread) || isNonImplementationThread(retagged))
    return yield* apply;
  return yield* withRepoSlotOrUserRequest({
    admission: yield* Effect.serviceOption(RepoConcurrencyAdmission.RepoConcurrencyAdmission),
    projections: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
    projectId: thread.projectId,
    // Admitted where the chat is counted: its worktree, or the repositories its commands run in.
    wakeThreadId: thread.id,
    wakeLeavesPassiveIntent: true,
    caller,
    runId: caller?.activeRunId ?? null,
    use: () => apply,
  });
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

/**
 * Whether the thread's clean worktree still holds exactly the files of the snapshot taken before its
 * first turn: such a chat changed nothing, so there is no work for a check to verify. Anything the
 * server cannot confirm counts as changed.
 */
const worktreeUnchangedSinceStart = Effect.fn("mcp.worktreeUnchangedSinceStart")(function* (
  threadId: ThreadId,
  worktreePath: string,
) {
  const projections = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
  );
  const checkpointStore = Option.getOrUndefined(
    yield* Effect.serviceOption(CheckpointStore.CheckpointStore),
  );
  if (projections === undefined || checkpointStore === undefined) return false;
  return yield* Effect.gen(function* () {
    const { checkpointScopes, checkpoints } = yield* projections.getCheckpointContext(threadId);
    // A root scope recorded before the thread moved into its worktree names another checkout.
    const root = checkpointScopes.find(
      (scope) => scope.kind === "root_run" && scope.cwd === worktreePath,
    );
    const start = checkpoints.find(
      (checkpoint) =>
        checkpoint.scopeId === root?.id &&
        checkpoint.ordinalWithinScope === 0 &&
        checkpoint.runId === null &&
        checkpoint.status === "ready",
    );
    if (start === undefined) return false;
    return yield* checkpointStore.cleanWorktreeMatchesCheckpoint({
      cwd: worktreePath,
      checkpointRef: start.ref,
    });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("settle gate could not compare the worktree with its start", {
        threadId,
        cause,
      }).pipe(Effect.as(false)),
    ),
  );
});

// The settle gate reads this many of the thread's newest receipts; one with more has unread ones.
const SETTLE_RECEIPTS_READ = 100;
// A stuck mount or a huge folder must not hold a settle; past this the folder counts as repository work.
const SCRATCH_CLASSIFY_TIMEOUT = "10 seconds";

/**
 * Only repository work leaves a check to verify, and a scratch folder never gets the start snapshot
 * `worktreeUnchangedSinceStart` compares with. A chat that edits, commits or pushes in a checkout
 * from scratch keeps its check; whatever the server cannot confirm counts as such work.
 */
const isScratchWithoutRepositoryWork = Effect.fn("mcp.isScratchWithoutRepositoryWork")(function* (
  thread: Pick<OrchestrationV2AppThread, "id" | "projectId">,
  worktreePath: string,
  receipts: ReadonlyArray<OrchestratorMcpCommandReceipt>,
) {
  if (
    receipts.length >= SETTLE_RECEIPTS_READ ||
    receipts.some((receipt) => receipt.worktree !== null || runsGitWrite(receipt.command))
  )
    return false;
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const checkpointStore = Option.getOrUndefined(
    yield* Effect.serviceOption(CheckpointStore.CheckpointStore),
  );
  const workspaceFolders = Option.getOrUndefined(
    yield* Effect.serviceOption(WorkspaceFolders.WorkspaceFolders),
  );
  const projections = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
  );
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  if (
    fileSystem === undefined ||
    checkpointStore === undefined ||
    workspaceFolders === undefined ||
    projections === undefined ||
    path === undefined
  )
    return false;
  return yield* Effect.gen(function* () {
    // Git also finds no repository in a folder that is gone, such as a removed worktree.
    const folder = yield* fileSystem
      .stat(worktreePath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (folder?.type !== "Directory") return false;
    if (yield* checkpointStore.isGitRepository(worktreePath)) return false;
    const { folders } = yield* workspaceFolders.forThread({
      projectId: thread.projectId,
      worktreePath,
    });
    if (folders.some((checkout) => checkout.isGitRepository)) return false;
    const { commands } = yield* projections.getThreadGitWrites(thread.id);
    if (
      commands.length >= ProjectionStore.GIT_WRITE_COMMANDS_LIMIT ||
      commands.some((command) => runsGitWrite(command.input))
    )
      return false;
    const editedFiles = yield* projections.getThreadEditedFiles(thread.id);
    if (editedFiles.length >= ProjectionStore.EDITED_FILES_LIMIT) return false;
    // A checkout made in scratch, or one edited from it, holds work no receipt shows.
    const touchesCheckout = yield* Effect.gen(function* () {
      if (yield* WorkspaceFolders.containsCheckout(worktreePath)) return true;
      return yield* WorkspaceFolders.editsCheckoutOutside(worktreePath, editedFiles);
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return !touchesCheckout;
  }).pipe(
    Effect.timeout(SCRATCH_CLASSIFY_TIMEOUT),
    Effect.catch((cause) =>
      Effect.logWarning("settle gate could not classify the thread's folder", {
        threadId: thread.id,
        cause,
      }).pipe(Effect.as(false)),
    ),
  );
});

/** What the server holds about the thread's outcome, read where the agent's own report cannot change it. */
const refuseUnverifiedSettle = Effect.fn("mcp.refuseUnverifiedSettle")(function* (
  thread: OrchestrationV2AppThread,
) {
  // Optional in the toolkit's context so it stays light; absent means nothing can be verified, so refuse.
  const gitWorkflow = Option.getOrUndefined(
    yield* Effect.serviceOption(GitWorkflowService.GitWorkflowService),
  );
  const runner = Option.getOrUndefined(yield* Effect.serviceOption(CommandRunner.CommandRunner));
  if (gitWorkflow === undefined || runner === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Not settled: the server cannot verify this thread's work right now. Try again.",
    });
  const unmergedWork: SettleGateUnmergedWork =
    thread.worktreePath === null
      ? null
      : yield* gitWorkflow.unmergedWork({ cwd: thread.worktreePath }).pipe(
          Effect.map(({ unmergedCommitCount, changedFileCount }) => ({
            unmergedCommitCount,
            changedFileCount,
          })),
          Effect.catch((error) =>
            Effect.succeed({ checkFailed: error instanceof Error ? error.message : String(error) }),
          ),
        );
  const receipts = yield* runner.receipts(thread.id, SETTLE_RECEIPTS_READ);
  const codeOutcome =
    thread.worktreePath !== null &&
    !isNonImplementationThread(thread) &&
    !(yield* isScratchWithoutRepositoryWork(thread, thread.worktreePath, receipts)) &&
    !(yield* worktreeUnchangedSinceStart(thread.id, thread.worktreePath));
  const reasons = settleRefusals({ codeOutcome, unmergedWork, receipts });
  if (reasons.length > 0)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Not settled: ${reasons.join(" ")} Unsettled work stays active; settle again once it is done.`,
    });
});

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  t3_request_settlement: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const requests = yield* SettlementRequests;
        return yield* requests.propose(yield* readCaller(), input.threadId);
      }),
    { linkedCallers: "allowed" },
  ),
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { task, threadId } = yield* scheduler
        .runNow({
          id: input.taskId,
          ...(input.clientRequestId === undefined
            ? {}
            : { requestKey: yield* scopedRequestKey(scope, input.clientRequestId) }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: task.lastRunStatus,
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined && input.intent === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return threadConfiguration(thread);
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const providers =
          input.modelSelection === undefined
            ? []
            : yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        const modelSelection =
          input.modelSelection === undefined
            ? undefined
            : yield* OrchestrationMcp.requireRegisteredModelSelection(
                providers,
                input.modelSelection,
              );
        const {
          threads,
          caller,
          projection: { thread },
        } = yield* readThread(input.threadId);
        // Refuse a forbidden agent-mode pick before the intent change mutates anything.
        if (modelSelection !== undefined)
          yield* refuseAgentModePick({
            callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
            picked: "options" in modelSelection ? modelSelection.options : undefined,
            descriptors: providerOptionDescriptors(
              providers.find((provider) => provider.instanceId === modelSelection.instanceId),
            ),
            held:
              thread.modelSelection.instanceId === modelSelection.instanceId
                ? thread.modelSelection.options
                : undefined,
          });
        let sequence =
          input.intent === undefined
            ? undefined
            : yield* setThreadIntent({ threads, caller, thread, intent: input.intent });
        if (modelSelection !== undefined) {
          const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
          sequence = (yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure))).sequence;
        }
        return sequence === undefined ? threadConfiguration(thread) : { sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const { threads, projection } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers,
            answeredByAgent: true,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
            held: runs.some((run) => run.queueHeld === true),
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        if (input.action === "resume") {
          // Starting a message that waits for a repository slot by hand would exceed the cap; the
          // repo-cap queue starts it when a slot frees.
          const { projection } = yield* readThread(input.threadId, ["runs", "messages"]);
          const waitingForSlot = queuedRunsInDeliveryOrder(projection).filter(
            (run) => run.queueHeldByRepoCap === true,
          );
          if (waitingForSlot.length > 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: repoCapQueueHeldMessage(waitingForSlot.length),
            });
          }
          return yield* dispatch(input.threadId, (common) =>
            input.queuedRunId === undefined
              ? { ...common, type: "queue.resume", respectRepoCapHold: true }
              : {
                  ...common,
                  type: "queued-run.start",
                  runId: input.queuedRunId,
                  respectRepoCapHold: true,
                },
          );
        }
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
              editedBy: { createdBy: "agent", creationSource: "mcp" },
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default: {
            const { threads, projection } = yield* readThread(input.threadId);
            const result = yield* threads
              .dispatch({
                type: "queued-run.cancel",
                commandId: yield* newCommandId(),
                threadId: projection.thread.id,
                runId,
                settleIfUnstarted: input.settleIfUnstarted ?? true,
              })
              .pipe(Effect.mapError(dispatchFailure));
            const settled = result.storedEvents.some(
              (stored) =>
                stored.event.type === "thread.settled" &&
                stored.event.payload.settledOverride === "settled",
            );
            return { sequence: result.sequence, cancelled: true, settled };
          }
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle" || input.action === "archive") {
        // A parent settling a finished helper after it holds the helper's result is not the helper
        // reporting its own work, and the helper's receipts say nothing about that result.
        if (input.action === "settle" && caller?.id === projection.thread.id)
          yield* refuseUnverifiedSettle(projection.thread);
        return yield* threads
          .organizeThread({
            ...common,
            action: input.action,
            byOwnAgent: caller?.id === projection.thread.id,
          })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "move_to_folder":
          if (input.folder === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "move_to_folder requires folder.",
            });
          }
          command = { ...common, type: "thread.folder.set", folder: input.folder };
          break;
        case "remove_from_folder":
          command = { ...common, type: "thread.folder.set", folder: null };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
