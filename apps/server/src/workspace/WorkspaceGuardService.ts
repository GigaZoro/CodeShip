import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2LinkOrigin,
  OrchestrationV2ReviewTargetProblem,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import { findCause } from "@t3tools/shared/errorCause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  findCaseVariantWorkspaceInDatabase,
  getWorkspaceInDatabase,
  gitObjectIdPattern,
  isWorktreeReservedInDatabase,
  SAVED_WORK_PREFIX,
  WorktreeOwnershipStore,
} from "./WorktreeOwnershipStore.ts";

const isGitCommandError = Schema.is(GitCommandError);
const isTaskFolderError = Schema.is(TaskFolderError);

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
    breakerTripped: Schema.optional(Schema.Boolean),
  },
) {
  private get diskFailure() {
    const cause = this.cause;
    return (isGitCommandError(cause) || isTaskFolderError(cause)) && cause.reason === "disk_full"
      ? cause
      : undefined;
  }

  get reason() {
    return this.diskFailure ? ("disk_full" as const) : undefined;
  }

  get freeBytes() {
    return this.diskFailure?.freeBytes;
  }

  override get message(): string {
    const disk = this.diskFailure;
    if (disk) return disk.detail;
    return this.branch === null
      ? `Could not recreate the worktree at ${this.worktreePath}.`
      : `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
  }
}

export const isWorktreeRecreateError = Schema.is(WorktreeRecreateError);
export const isWorkspaceDiskFull = (cause: unknown) =>
  isWorktreeRecreateError(cause) && cause.reason === "disk_full";
export const isWorkspaceBreakerTripped = (cause: unknown) =>
  isWorktreeRecreateError(cause) && cause.breakerTripped === true;
export const isWorkspaceBranchCheckedOut = (cause: unknown) =>
  isGitCommandError(cause) && cause.reason === "branch_checked_out_in_worktree";

export class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return this.branch === null
      ? `Could not recreate the worktree at ${this.worktreePath}: the project workspace has no commit to start it from.`
      : `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

export const WorkspaceMissingReason = Schema.Literals([
  "project_root",
  "external_worktree",
  "project_missing",
  "foreign_checkout",
  "corrupted_zombie_nonempty",
  "human_locked",
  "branch_in_use",
  "diverged",
  "detached_head_missing",
  "read_only",
  "release_pending",
  "release_held",
  "circuit_open",
]);
export type WorkspaceMissingReason = typeof WorkspaceMissingReason.Type;

export const workspaceMissingReasonText: Record<WorkspaceMissingReason, string> = {
  project_root: "it is the project folder itself, which is never recreated automatically",
  external_worktree: "it is outside the managed worktrees folder, so it is never recreated",
  project_missing: "its project is no longer registered",
  foreign_checkout: "it holds a checkout of another repository or a nested folder",
  corrupted_zombie_nonempty:
    "it lost its Git checkout but still holds files, which could not be moved aside",
  human_locked: "its Git worktree entry is locked by someone else",
  branch_in_use: "its branch is already checked out in another worktree",
  diverged: "the last known commit and the pushed branch have diverged",
  detached_head_missing: "its detached commit no longer exists",
  read_only: "a read-only run cannot recreate it",
  release_pending: "it was released, and only a new message can restore it",
  release_held: "its release record holds it for recovery, so it is not recreated automatically",
  circuit_open: "the last automatic recovery failed; send a new message to retry",
};

/** Structured failure for UI and Chat Doctor: an enum, the path, and commit names only. */
export class WorkspaceMissingDiagnostic extends Schema.TaggedError<WorkspaceMissingDiagnostic>()(
  "WorkspaceMissingDiagnostic",
  {
    reason: WorkspaceMissingReason,
    worktreePath: Schema.String,
    branch: Schema.NullOr(Schema.String),
    expectedSha: Schema.optional(Schema.String),
    foundSha: Schema.optional(Schema.String),
  },
) {
  get code(): string {
    return `workspace_missing:${this.reason}`;
  }

  override get message(): string {
    const shas =
      this.expectedSha !== undefined && this.foundSha !== undefined
        ? ` (last known ${this.expectedSha}, found ${this.foundSha})`
        : "";
    return `The workspace ${this.worktreePath} is not a usable checkout: ${workspaceMissingReasonText[this.reason]}${shas}. Start a new worktree or restore it by hand.`;
  }
}

export const isWorkspaceMissingDiagnostic = Schema.is(WorkspaceMissingDiagnostic);

/** Git never answered, so nothing is known about the checkout: not proof that it is gone. */
export type WorkspaceGitUnanswered = GitCommandError & {
  readonly reason: "timed_out" | "host_exhausted" | "no_answer";
};
export const isWorkspaceGitUnanswered = (cause: unknown): cause is WorkspaceGitUnanswered =>
  isGitCommandError(cause) &&
  (cause.reason === "timed_out" ||
    cause.reason === "host_exhausted" ||
    cause.reason === "no_answer");

/** The unanswered Git behind an error, however many steps wrapped it in a failure of their own. */
export const findUnansweredGit = (error: unknown): WorkspaceGitUnanswered | undefined =>
  findCause(error, isWorkspaceGitUnanswered);

export interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly settledOverride?: OrchestrationV2AppThread["settledOverride"] | undefined;
  readonly settledReason?: OrchestrationV2AppThread["settledReason"] | undefined;
  readonly parkedWork?: OrchestrationV2AppThread["parkedWork"] | undefined;
}

export type WorktreeRecoveryError =
  | WorkspaceGitUnanswered
  | WorkspaceMissingDiagnostic
  | WorktreeRecreateError
  | WorktreeRecreateNoBaseError;

/** Native worktree lock reason CodeShip owns; any other lock belongs to a person. */
export const MANAGED_WORKTREE_LOCK_REASON = "codeship:managed";

/** Every way a thread's checkout is used; each passes through the guard first. */
export type WorkspaceEntryPoint =
  | "turn-start"
  | "send"
  | "terminal"
  | "fork"
  | "rollback"
  | "session";

export interface RecoveredWorktree {
  readonly project: Project;
  readonly worktreePath: string;
  /** Model-facing `<workspace_recovery_notice>`, set only when the recovered head moved. */
  readonly notice: string | undefined;
}

export type WorkspaceGuardOutcome =
  | { readonly _tag: "live" }
  /** Not a managed checkout (or a task folder): the guard never judges or recreates it. */
  | { readonly _tag: "unmanaged" }
  /** A release record owns this checkout; only turn start may restore it. */
  | { readonly _tag: "reserved" }
  | ({ readonly _tag: "recovered" } & RecoveredWorktree);

export interface EnsureOptions {
  /** A reviewer can only recreate its accepted commit, even if its branch moved. */
  readonly reviewHead?: string | undefined;
  readonly entryPoint: WorkspaceEntryPoint;
  readonly readOnly?: boolean | undefined;
  /** A person asked for this run, so a tripped circuit breaker gets one more attempt. */
  readonly explicitRetry?: boolean | undefined;
  /** False when the caller reads the recreated index right away. Defaults to true. */
  readonly refreshIndexInBackground?: boolean | undefined;
  /**
   * Caller confirmed under the lease that no recovery-stage release owns this checkout for this
   * thread. An active or finished record yields; a quarantined or in-flight release still blocks.
   */
  readonly overrideUnheldRelease?: boolean | undefined;
}

export interface LiveWorktreeHead {
  readonly headSha: string | null;
  readonly headState: "branch" | "detached";
}

// Only identifier-safe characters reach the model; a branch name is user-controlled text.
const noticeBranch = (branch: string | null) =>
  branch === null ? "detached" : branch.replace(/[^A-Za-z0-9._/-]/g, "_").slice(0, 200);
const noticeSha = (sha: string | null) =>
  sha !== null && gitObjectIdPattern.test(sha) ? sha : "unknown";

export const formatWorkspaceRecoveryNotice = (input: {
  readonly reason: "head_moved";
  readonly branch: string | null;
  readonly previousHead: string | null;
  readonly recoveredHead: string | null;
}) =>
  `<workspace_recovery_notice reason="${input.reason}" branch="${noticeBranch(input.branch)}" previous_head="${noticeSha(input.previousHead)}" recovered_head="${noticeSha(input.recoveredHead)}">The thread's workspace was missing and was recreated from Git. Uncommitted changes from before are not in it. Check the recovered commit before continuing.</workspace_recovery_notice>`;

/** Reads release state as `releasedWorktree` does: the store, else the state database file. */
export const makeOwnershipReads = Effect.gen(function* () {
  const dbPath = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
  )?.dbPath;
  const ownershipStore = Option.getOrUndefined(yield* Effect.serviceOption(WorktreeOwnershipStore));
  return {
    ownershipStore,
    workspaceRow: (worktreePath: string) =>
      (ownershipStore !== undefined
        ? ownershipStore.getWorkspace(worktreePath)
        : dbPath !== undefined
          ? getWorkspaceInDatabase(dbPath, worktreePath)
          : Effect.succeed(null)
      ).pipe(Effect.orElseSucceed(() => null)),
    // A quarantined or in-flight release, a case-variant alias, or an unreadable record holds the checkout.
    releaseYields: Effect.fn("WorkspaceGuard.releaseYields")(
      function* (worktreePath: string) {
        const row =
          ownershipStore !== undefined
            ? yield* ownershipStore.getWorkspace(worktreePath)
            : dbPath !== undefined
              ? yield* getWorkspaceInDatabase(dbPath, worktreePath)
              : null;
        if (
          row === null ||
          (row.releaseStage && row.durableRef?.startsWith(SAVED_WORK_PREFIX)) ||
          row.state === "quarantined" ||
          row.state === "releasing"
        )
          return false;
        const variant =
          ownershipStore !== undefined
            ? yield* ownershipStore.findCaseVariantWorkspace(worktreePath)
            : yield* findCaseVariantWorkspaceInDatabase(dbPath!, worktreePath);
        return variant === null;
      },
      Effect.orElseSucceed(() => false),
    ),
    // An unreadable record counts as reserved, so a release in flight is never raced.
    isReserved: (worktreePath: string) =>
      (ownershipStore !== undefined
        ? ownershipStore.isReserved(worktreePath)
        : dbPath !== undefined
          ? isWorktreeReservedInDatabase(dbPath, worktreePath)
          : Effect.succeed(false)
      ).pipe(Effect.orElseSucceed(() => true)),
  };
});

// Kept separate from WorkspaceGuard.ts so orchestration services stay acyclic with GitWorkflowService.
export class WorkspaceGuard extends Context.Service<
  WorkspaceGuard,
  {
    readonly ensure: (
      thread: WorktreeThread,
      options: EnsureOptions,
    ) => Effect.Effect<WorkspaceGuardOutcome, WorktreeRecoveryError>;
    readonly verify: (
      thread: WorktreeThread,
      entryPoint: WorkspaceEntryPoint,
    ) => Effect.Effect<void, WorktreeRecoveryError>;
    readonly isReservedCheckout: (worktreePath: string) => Effect.Effect<boolean>;
    readonly reviewCheckoutProblem: (target: {
      readonly path: string;
      readonly head: string;
    }) => Effect.Effect<OrchestrationV2ReviewTargetProblem | null>;
    readonly isLiveWorktree: (
      worktreePath: string,
      expectedRepoRoot: string,
    ) => Effect.Effect<LiveWorktreeHead | null, WorkspaceGitUnanswered>;
    /** Send path: takes the lease itself and keeps a recreated checkout for turn start's setup. */
    readonly restore: (
      thread: WorktreeThread,
      options: { readonly explicitRetry: boolean },
    ) => Effect.Effect<void, WorktreeRecoveryError>;
    /** A checkout this guard recreated for the thread whose setup has not run yet. */
    readonly takeRecreated: (threadId: ThreadId) => Effect.Effect<RecoveredWorktree | undefined>;
  }
>()("t3/workspace/WorkspaceGuardService/WorkspaceGuard") {}

/**
 * For runtimes without Git checkouts (replay harnesses, focused tests): never touches Git, but
 * still reports release reservations so turn start and rollback keep their receipt handling.
 */
export const layerNoop = Layer.effect(
  WorkspaceGuard,
  Effect.gen(function* () {
    const { isReserved } = yield* makeOwnershipReads;
    const isReservedCheckout = Effect.fn("WorkspaceGuard.noop.isReservedCheckout")(function* (
      worktreePath: string,
    ) {
      return yield* isReserved(worktreePath);
    });
    return {
      ensure: Effect.fn("WorkspaceGuard.noop.ensure")(function* (thread: WorktreeThread) {
        const reserved =
          thread.worktreePath !== null && (yield* isReservedCheckout(thread.worktreePath));
        return (reserved ? { _tag: "reserved" } : { _tag: "unmanaged" }) as WorkspaceGuardOutcome;
      }),
      verify: Effect.fn("WorkspaceGuard.noop.verify")(() => Effect.undefined),
      isReservedCheckout,
      reviewCheckoutProblem: Effect.fn("WorkspaceGuard.noop.reviewCheckoutProblem")(() =>
        Effect.succeed("target_status_unverified"),
      ),
      isLiveWorktree: Effect.fn("WorkspaceGuard.noop.isLiveWorktree")(() => Effect.succeed(null)),
      restore: Effect.fn("WorkspaceGuard.noop.restore")(() => Effect.void),
      takeRecreated: Effect.fn("WorkspaceGuard.noop.takeRecreated")(() => Effect.undefined),
    };
  }),
);
