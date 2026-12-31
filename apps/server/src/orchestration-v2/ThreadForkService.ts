import { ContextTransferId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  launchWork,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as WorkspaceGuard from "../workspace/WorkspaceGuardService.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

export interface ThreadForkPlanV2 {
  readonly targetThread: OrchestrationV2AppThread;
  readonly transfer: OrchestrationV2ContextTransfer;
}

export class ThreadForkPlanError extends Schema.TaggedError<ThreadForkPlanError>()(
  "ThreadForkPlanError",
  {
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class ThreadForkWorkspaceError extends Schema.TaggedError<ThreadForkWorkspaceError>()(
  "ThreadForkWorkspaceError",
  {
    sourceThreadId: ThreadId,
    worktreePath: Schema.String,
    reason: Schema.optional(WorkspaceGuard.WorkspaceMissingReason),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (WorkspaceGuard.isWorkspaceGitTimeout(this.cause)) return this.cause.message;
    const why =
      this.reason === undefined
        ? ""
        : `: ${WorkspaceGuard.workspaceMissingReasonText[this.reason]}`;
    return `Couldn't fork: the source thread's workspace ${this.worktreePath} is not a usable checkout${why}.`;
  }
}

/** A fork inherits the source's checkout, so the source must hold a live one first. */
export const admitForkWorkspace = Effect.fn("ThreadForkService.admitForkWorkspace")(function* (
  source: WorkspaceGuard.WorktreeThread,
  options: { readonly explicitRetry: boolean },
) {
  const worktreePath = source.worktreePath;
  if (worktreePath === null) return;
  const guard = yield* WorkspaceGuard.WorkspaceGuard;
  yield* withWorkspaceLease(
    worktreePath,
    guard.ensure(source, { entryPoint: "fork", explicitRetry: options.explicitRetry }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadForkWorkspaceError({
          sourceThreadId: source.id,
          worktreePath,
          ...(WorkspaceGuard.isWorkspaceMissingDiagnostic(cause) ? { reason: cause.reason } : {}),
          cause,
        }),
    ),
  );
});

/** waiting means provider-finished with checkpoint capture pending. */
export function isForkableSourceRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "waiting" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function forkableSourceRunStatusError(
  run: Pick<OrchestrationV2Run, "id" | "status">,
): string {
  return `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.`;
}

export interface ThreadForkServiceV2Shape {
  readonly plan: (input: {
    readonly sourceProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** Null only for a side chat whose parent has no stable run yet. */
    readonly sourceRun: OrchestrationV2Run | null;
    readonly sourceProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly sourceTokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
    readonly canonicalSourcePoint: OrchestrationV2ContextSourcePoint;
    readonly transferId: ContextTransferId;
    readonly targetThreadId: ThreadId;
    readonly title?: string;
    readonly sideChat?: boolean;
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<ThreadForkPlanV2, ThreadForkPlanError>;
}

export class ThreadForkServiceV2 extends Context.Service<
  ThreadForkServiceV2,
  ThreadForkServiceV2Shape
>()("t3/orchestration-v2/ThreadForkService/ThreadForkServiceV2") {}

export const layer: Layer.Layer<ThreadForkServiceV2> = Layer.succeed(
  ThreadForkServiceV2,
  ThreadForkServiceV2.of({
    plan: Effect.fn("ThreadForkService.plan")(function* (input) {
      const { sourceRun } = input;
      const sourceLineage = input.sourceProjection.thread.lineage;
      // A task a linked environment delegated here is a subagent of a remote thread.
      if (
        input.sideChat &&
        (sourceLineage.sideChat ||
          sourceLineage.relationshipToParent === "subagent" ||
          input.sourceProjection.thread.delegatedFrom !== undefined)
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: sourceLineage.sideChat
            ? "A side chat cannot start another side chat."
            : "A subagent cannot start a side chat.",
        });
      }
      if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: forkableSourceRunStatusError(sourceRun),
        });
      }
      // The remote parent delegated the source thread, not its forks, and its scope key names the
      // source as that work's owner. Stars bookmark the source's messages, and those past the
      // fork point are not in the fork.
      const {
        delegatedFrom: _delegatedFrom,
        launchedFrom: _launchedFrom,
        repoCapBypass: _repoCapBypass,
        kind: _workKind,
        round: _workRound,
        scopeKey: _scopeKey,
        starredMessageIds: _starredMessageIds,
        workflowRun: _workflowRun,
        ...inherited
      } = input.sourceProjection.thread;
      const title = input.title ?? `${input.sourceProjection.thread.title} fork`;
      const targetThread: OrchestrationV2AppThread = {
        ...inherited,
        ...launchWork(
          { title, issues: inherited.issues, pullRequests: inherited.pullRequests },
          inherited,
        ),
        // PR context follows the conversation; watching remains the source thread's responsibility.
        pullRequests: input.sourceProjection.thread.pullRequests?.map(
          ({ watch: _watch, ...link }) => link,
        ),
        createdBy: input.createdBy,
        creationSource: input.creationSource,
        id: input.targetThreadId,
        title,
        // The source's title job and rename stay with the source thread.
        titleRegeneration: null,
        titleRenamed: false,
        organizeAfterRun: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.sourceProjection.thread.id,
          relationshipToParent: "fork",
          rootThreadId: input.sourceProjection.thread.lineage.rootThreadId,
          ...(input.sideChat ? { sideChat: true } : {}),
        },
        forkedFrom:
          sourceRun === null
            ? null
            : { type: "run", threadId: input.sourceProjection.thread.id, runId: sourceRun.id },
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        settledReason: null,
        parkedWork: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        autoSettleDisabledAt: null,
        // A guest link belongs to the thread it was made for.
        guestShare: null,
        lastVisitedAt: null,
        unreadResultAt: null,
        // A fork is a new thread; it does not inherit how often the source was opened.
        opens: null,
        deletedAt: null,
      };
      const transfer: OrchestrationV2ContextTransfer = {
        id: input.transferId,
        type: "fork",
        sourceThreadId: input.sourceProjection.thread.id,
        targetThreadId: input.targetThreadId,
        sourcePoint: input.canonicalSourcePoint,
        basePoint: null,
        sourceProviderInstanceId:
          sourceRun?.providerInstanceId ?? input.sourceProjection.thread.providerInstanceId,
        // Only native forks retain this context; portable handoffs rebuild it.
        sourceTokenUsage:
          (sourceRun?.status === "completed" || sourceRun?.status === "waiting") &&
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? input.sourceTokenUsage
            : undefined,
        targetProviderInstanceId: null,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: input.createdBy,
        error:
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? null
            : "Source provider thread does not expose a strong native thread ref.",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        consumedAt: null,
      };
      return { targetThread, transfer };
    }),
  }),
);
