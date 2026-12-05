import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  ProviderThreadId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  orchestrationV2RunTurnEnded,
  repositoryRewindCheckpoint,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { releasedWorktree } from "../workspace/worktreeRelease.ts";
import {
  releaseReceiptPath,
  WorktreeReleaseReceiptError,
} from "../workspace/worktreeReleaseReceipt.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
  withWorkspaceProcessStart,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { starsAfterRunRollback } from "./messageStars.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import {
  type BackgroundWorkStop,
  cancelledRosterTaskWork,
  latestStartedRun,
  lostBackgroundWorkRecord,
  workStartedBy,
} from "./RestartBackgroundNote.ts";
import {
  isRuntimePolicyAboveCeilingError,
  isRuntimePolicyReadOnlyUnsupportedError,
  RuntimePolicyV2,
} from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export const LATER_RUN_ACTIVE_MESSAGE =
  "A later turn is still running. Stop the agent, then try again.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "worktree-recovery-required",
      "later-run-active",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "worktree-recovery-required":
        return isWorktreeReleaseReceiptError(this.cause)
          ? this.cause.message
          : "This checkout has a worktree release record. Send a follow-up in the owning chat to recover the checkout, then retry rollback.";
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "later-run-active":
        return LATER_RUN_ACTIVE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isWorktreeReleaseReceiptError = Schema.is(WorktreeReleaseReceiptError);

/**
 * Only known recovery, runtime policy and Git lock messages are safe to show clients.
 * Other failures can include internal ids or raw Git output.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "later-run-active" || error.reason === "worktree-recovery-required")
    return error.message;
  if (
    isRuntimePolicyAboveCeilingError(error.cause) ||
    isRuntimePolicyReadOnlyUnsupportedError(error.cause)
  ) {
    return error.cause.message;
  }
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const config = yield* ServerConfig.ServerConfig;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    /** The events that record `work` on `run` as lost with the process a rollback closed. */
    const lostWorkEvents = Effect.fnUntraced(function* (input: {
      readonly run: OrchestrationV2Run;
      readonly cause: BackgroundWorkStop;
      readonly work: ReadonlyArray<OrchestrationV2RestartCancelledBackgroundWork>;
      readonly now: DateTime.Utc;
    }) {
      const { run, now } = input;
      if (input.work.length === 0) return [];
      const record = lostBackgroundWorkRecord(input);
      const base = {
        threadId: run.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
      };
      const eventId = ids.allocate.event();
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...base,
          id: yield* eventId,
          type: "run.background-work-cancelled",
          payload: {
            runId: run.id,
            restartCancelledBackgroundWork: record.restartCancelledBackgroundWork,
          },
        },
        ...(record.notice === undefined
          ? []
          : [
              {
                ...base,
                id: yield* eventId,
                type: "turn-item.updated" as const,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                payload: record.notice,
              },
            ]),
      ];
      return events;
    });

    /**
     * A rollback that fails after the provider closed its process rewound nothing, so the latest
     * run takes the work that process ran and no run holds yet, in the write that empties the
     * roster. One whose own write committed before the failure recorded the loss already.
     */
    const recordWorkLostToFailedRollback = Effect.fn(
      "orchestrationV2.checkpointRollback.recordWorkLostToFailedRollback",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly keptRunId: RunId | null;
      readonly rolledBackRunIds: ReadonlyArray<RunId>;
      readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
    }) {
      yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const { threadId, providerThreadId, tasks } = input;
          const now = yield* DateTime.now;
          const { runs, providerThreads } = yield* projections.getThreadRecords(
            threadId,
            ["runs", "providerThreads"],
            {
              runIds: [
                ...(input.keptRunId === null ? [] : [input.keptRunId]),
                ...input.rolledBackRunIds,
              ],
            },
          );
          if (
            runs.some(
              (run) => run.status === "rolled_back" && input.rolledBackRunIds.includes(run.id),
            )
          )
            return;
          const recorded = new Set(
            runs.flatMap((run) =>
              (run.restartCancelledBackgroundWork ?? []).map((work) => work.id),
            ),
          );
          const stored = providerThreads.find((candidate) => candidate.id === providerThreadId);
          const listed = stored?.pendingBackgroundTasks ?? [];
          const lostIds = new Set(tasks.map((task) => task.taskId));
          const remaining = listed.filter((task) => !lostIds.has(task.taskId));
          const run = latestStartedRun(runs, providerThreadId);
          const events: Array<OrchestrationV2DomainEvent> = [];
          if (stored !== undefined && remaining.length !== listed.length) {
            events.push({
              id: yield* ids.allocate.event(),
              type: "provider-thread.updated",
              threadId,
              driver: stored.driver,
              providerInstanceId: stored.providerInstanceId,
              occurredAt: now,
              payload: { ...stored, pendingBackgroundTasks: remaining, updatedAt: now },
            });
          }
          if (run !== undefined) {
            events.push(
              ...(yield* lostWorkEvents({
                run,
                cause: "process-ended",
                work: tasks.map(cancelledRosterTaskWork).filter((work) => !recorded.has(work.id)),
                now,
              })),
            );
          }
          if (events.length > 0) yield* eventSink.write({ events });
        }),
      );
    });

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
    }) {
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      const { providerThread, checkpoint, scope, targetAttempt, laterRuns, staleCheckpoints } =
        context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      // The conversation cannot be cut under a live turn, and the turn would outlive the rewind.
      if (laterRuns.some((run) => !orchestrationV2RunTurnEnded(run.status))) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "later-run-active",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const targetOrdinal = checkpoint.appRunOrdinal ?? 0;
      const rollbackTarget: ProviderAdapter.ProviderAdapterV2RollbackTarget =
        targetOrdinal === 0
          ? {
              type: "thread_start",
              checkpointId: checkpoint.id,
              appRunOrdinal: 0,
            }
          : yield* Effect.gen(function* () {
              const targetTurn =
                latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
                context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
              if (
                targetAttempt === undefined ||
                targetTurn === undefined ||
                targetTurn.providerThreadId !== providerThread.id
              ) {
                return yield* new CheckpointRollbackExecutionError({
                  reason: "provider-turn-unavailable",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                });
              }
              const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
                providerThreadId: providerThread.id,
                providerTurnId: targetTurn.id,
                attemptId: targetAttempt.id,
              });
              const message =
                attempt === undefined
                  ? undefined
                  : yield* projections.getRunMessage(input.threadId, attempt.runId);
              return {
                type: "provider_turn" as const,
                checkpointId: checkpoint.id,
                appRunOrdinal: targetOrdinal,
                providerTurn: targetTurn,
                ...(message === undefined ? {} : { message }),
              };
            });

      const managed =
        worktreePath != null && branch != null && (yield* isManagedWorktreePath(worktreePath));
      const missing = managed && !(yield* fileSystem.exists(worktreePath));
      if (managed) {
        // Turn start owns release recovery, including setup and the association with saved files.
        // Rollback may use a separately registered replacement only after the same identity check.
        const recoveryRequired = (cause?: unknown) =>
          new CheckpointRollbackExecutionError({
            reason: "worktree-recovery-required",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
            cause,
          });
        const canonical = yield* releaseReceiptPath(worktreePath);
        const receipt = yield* releasedWorktree(
          fileSystem,
          path.join(config.stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY),
          canonical,
          context.thread,
          projections.getThreadShell,
          !missing,
          Effect.fnUntraced(function* (identity: string) {
            const project = yield* projects.get(context.thread.projectId);
            if (Option.isNone(project)) return yield* recoveryRequired();
            yield* gitWorkflow.recoverInterruptedWorktree(
              canonical,
              project.value.workspaceRoot,
              branch,
              {
                replacementOf: identity,
              },
            );
          }),
        ).pipe(Effect.mapError(recoveryRequired));
        if (receipt) return yield* recoveryRequired();
      }

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      if (taskFolder !== null && branch != null) {
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: (checkout) =>
            gitWorkflow
              .pruneWorktrees({ cwd: checkout.repositoryPath })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: checkout.repositoryPath, refName: branch, path: checkout.worktreePath },
                    { refreshIndexInBackground: !restoreFiles },
                  ),
                ),
              ),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.value.workspaceRoot })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.value.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexInBackground: !restoreFiles },
                  ),
                ),
              );
            if (leftover) {
              // Set aside, not removed: a checkout that fails puts the folder and its files back.
              yield* Effect.acquireUseRelease(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  return aside;
                }),
                () => recreate,
                (aside, exit) =>
                  (Exit.isSuccess(exit)
                    ? Effect.void
                    : fileSystem
                        .remove(worktreePath, { recursive: true, force: true })
                        .pipe(
                          Effect.andThen(
                            fileSystem.rename(path.join(aside, "folder"), worktreePath),
                          ),
                        )
                  ).pipe(
                    Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Edit from here left a worktree folder set aside", {
                        worktreePath,
                        setAside: path.join(aside, "folder"),
                        cause,
                      }),
                    ),
                  ),
              );
            } else {
              yield* recreate;
            }
          }
        }
      }

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const repositoryTargets = repositories.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
        ...(providerThread.pinnedSystemInstructions == null
          ? {}
          : { initialPinnedSystemInstructions: providerThread.pinnedSystemInstructions }),
      });

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      const snapshot: Pick<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        "providerThread" | "lostBackgroundTasks"
      > =
        laterRuns.length === 0
          ? { providerThread }
          : yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
            });
      const lostTasks = snapshot.lostBackgroundTasks ?? [];
      const rolledBackRunIds = laterRuns.map((run) => run.id);

      // Lock against full-row thread writes that could restore the old native session after rollback.
      const writeRollback = threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const lostWork = lostTasks.map(cancelledRosterTaskWork);
          // The rewound conversation no longer knows the work rolled-back turns started, now or
          // in an earlier rollback, and a note about it would have the agent start it again.
          // Records of removed runs still count as notes, so theirs are pruned too.
          const prunedRunIds = (yield* projections.getRunsWithLostBackgroundWork(input.threadId))
            .filter((run) => run.status === "rolled_back" || rolledBackRunIds.includes(run.id))
            .map((run) => run.id);
          const reconciles = lostWork.length > 0 || prunedRunIds.length > 0;
          const storedRuns = reconciles
            ? (yield* projections.getThreadRecords(input.threadId, ["runs"], {
                runIds: [...(checkpoint.runId === null ? [] : [checkpoint.runId]), ...prunedRunIds],
              })).runs
            : [];
          const discarded = reconciles
            ? workStartedBy(
                yield* projections.getRunTurnItemIdentities(input.threadId, [
                  ...new Set([...rolledBackRunIds, ...prunedRunIds]),
                ]),
              )
            : () => false;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event(),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            const thread = yield* projections.getThread(input.threadId);
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          for (const staleCheckpoint of staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          for (const run of laterRuns) {
            const rootNode = context.rootNodes.find((candidate) => candidate.id === run.rootNodeId);
            // Left out, the stored record stays; the pruning below is the only change to it.
            const { restartCancelledBackgroundWork: _recorded, ...rolledBack } = run;
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...rolledBack, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          for (const run of storedRuns) {
            const recorded = run.restartCancelledBackgroundWork ?? [];
            const remaining = recorded.filter((work) => !discarded(work));
            if (!prunedRunIds.includes(run.id) || remaining.length === recorded.length) continue;
            events.push(
              yield* makeEvent({
                type: "run.background-work-cancelled",
                threadId: input.threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { runId: run.id, restartCancelledBackgroundWork: remaining },
              }),
            );
          }
          // The latest run that stays takes what the rollback's own process close stopped.
          const kept = latestStartedRun(
            storedRuns.filter((run) => !rolledBackRunIds.includes(run.id)),
            providerThread.id,
          );
          if (kept !== undefined) {
            events.push(
              ...(yield* lostWorkEvents({
                run: kept,
                cause: "rolled-back",
                work: lostWork.filter((work) => !discarded(work)),
                now,
              })),
            );
          }
          const stars = yield* starsAfterRunRollback(projections, input.threadId, rolledBackRunIds);
          if (stars !== undefined) {
            events.push(
              yield* makeEvent({
                type: "thread.message-stars-updated",
                threadId: input.threadId,
                occurredAt: now,
                payload: stars,
              }),
            );
          }
          yield* eventSink.write({ events });
        }),
      );

      yield* Effect.gen(function* () {
        if (restoreFiles) {
          yield* checkpoints.restore({ targets: restoreTargets, scopes: [scope, ...repositories] });
        }
        const staleScopeCheckpoints = staleCheckpoints.filter(
          (stale) => stale.scopeId === scope.id,
        );
        if (staleScopeCheckpoints.length > 0) {
          yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints });
        }
        yield* checkpoints.discardRepositorySnapshots({
          rootScope: scope,
          thread: context.thread,
          ordinals: laterRuns.map((run) => run.ordinal),
        });
        yield* writeRollback;
      }).pipe(
        Effect.onError(() =>
          lostTasks.length === 0
            ? Effect.void
            : recordWorkLostToFailedRollback({
                threadId: input.threadId,
                providerThreadId: providerThread.id,
                keptRunId: checkpoint.runId,
                rolledBackRunIds,
                tasks: lostTasks,
              }).pipe(Effect.ignoreCause({ log: true })),
        ),
      );
    });

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // restore no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing. Either may recreate a missing
          // checkout or run its layout command, so both are admitted.
          yield* withWorkspaceProcessStart(
            input.restoreFiles === false
              ? rollback
              : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback),
            [worktreePath],
          );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
