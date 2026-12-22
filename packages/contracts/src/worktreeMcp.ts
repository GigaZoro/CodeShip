import * as Schema from "effect/Schema";

import { GitRefName, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { VcsListRefsResult } from "./git.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: GitRefName,
  baseRef: Schema.optional(
    GitRefName.pipe(
      Schema.annotateEncoded({
        description: "Default: checked-out branch.",
      }),
    ),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).pipe(
      Schema.annotateEncoded({
        description: "Work to resume in the worktree next turn. Omitted: thread waits.",
      }),
    ),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  baseRef: GitRefName,
  startedFromOrigin: Schema.Boolean,
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

/** Another unsettled thread whose checkout is the same folder. */
export const WorktreeMcpCoOwner = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  relationship: Schema.Literals(["family", "independent"]).annotate({
    description:
      "`family`: same thread family, released with its root. `independent`: blocks `t3_worktree_release` until it settles.",
  }),
});
export type WorktreeMcpCoOwner = typeof WorktreeMcpCoOwner.Type;

const CoOwners = Schema.Array(WorktreeMcpCoOwner).annotate({
  description: "Other unsettled threads using this checkout.",
});

export const WorktreeMcpStatusResult = Schema.Struct({
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `t3_worktree_handoff`.",
  }),
  unmergedWork: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        unmergedCommitCount: NonNegativeInt.annotate({
          description: "Commits not on the default branch, as of a fresh fetch.",
        }),
        changedFileCount: NonNegativeInt.annotate({
          description: "Uncommitted and untracked files.",
        }),
      }),
      Schema.Struct({ checkFailed: Schema.String }),
    ]),
  ).annotate({
    description:
      "The worktree's work that is not on the default branch, the check Settle runs. Null without a worktree; `checkFailed` is not a pass. A squash still counts once the default branch has changed the same lines.",
  }),
  coOwners: CoOwners,
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

export const WorktreeMcpListResult = Schema.Struct({
  ...VcsListRefsResult.fields,
  coOwners: CoOwners,
});
export type WorktreeMcpListResult = typeof WorktreeMcpListResult.Type;

const DurableRef = TrimmedNonEmptyString.check(Schema.isPattern(/^refs\//));

export const WorktreeMcpReleaseInput = Schema.Struct({
  durableRef: Schema.optional(
    DurableRef.annotate({
      description:
        "Full ref that holds this branch's work, such as `refs/remotes/origin/main`. Default: the remote's default branch.",
    }),
  ),
  alsoDurableRefs: Schema.optional(
    Schema.Array(DurableRef)
      .check(Schema.isMaxLength(16))
      .annotate({ description: "More full refs for history `durableRef` lacks." }),
  ),
  saveIgnored: Schema.optional(
    Schema.Boolean.annotate({
      description: "Keep every ignored file in a private backup. Default false.",
    }),
  ),
});
export type WorktreeMcpReleaseInput = typeof WorktreeMcpReleaseInput.Type;

export const WorktreeMcpReleaseResult = Schema.Struct({
  status: Schema.Literals(["queued", "blocked"]),
  worktreePath: TrimmedNonEmptyString,
  durableRef: Schema.NullOr(TrimmedNonEmptyString),
  coOwners: CoOwners,
  note: Schema.String,
});
export type WorktreeMcpReleaseResult = typeof WorktreeMcpReleaseResult.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "thread_not_found",
      "project_not_found",
      "already_in_worktree",
      "handoff_in_progress",
      "invalid_request",
      "operation_failed",
      "thread_credential_required",
    ]),
    message: Schema.String,
  },
) {}
