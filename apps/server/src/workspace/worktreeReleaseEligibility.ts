/**
 * The release eligibility rules shared by the storage sweep and the out-of-process
 * `t3 thread release-worktree` preflight. The preflight runs on node:sqlite and the sweep on the
 * Effect SqlClient, so SQL rules are plain text both can run; a rule kept in one copy per path
 * drifts, and the CLI then queues releases the sweep keeps forever.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";

import { isLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import { existingWorkspacePath, type WorkspaceLeasePathError } from "./workspaceLease.ts";

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
export const ENDED_INCOMPLETE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
export const isTerminalRunStatus = (status: string) =>
  status === "completed" || ENDED_INCOMPLETE_RUN_STATUSES.has(status);

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
const ACTIVE_RUN_STATUS_SQL = [...ACTIVE_RUN_STATUSES].map(sqlText).join(", ");

/** Mirrors idleCompactionOf, including JavaScript trim whitespace. */
export const idleCompactionMessageSql = (alias: string) => `(
  ${alias}.role = 'user'
  AND lower(trim(json_extract(${alias}.payload_json, '$.text'),
    char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
      8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
  )) = ${sqlText(IDLE_COMPACTION_TEXT)}
  AND coalesce(json_array_length(${alias}.payload_json, '$.attachments'), 0) = 0
  AND (
    json_extract(${alias}.payload_json, '$.idleCompaction') IS NOT NULL
    OR (
      json_extract(${alias}.payload_json, '$.createdBy') = 'agent'
      AND json_extract(${alias}.payload_json, '$.creationSource') = 'server'
    )
  )
)`;

/** Mirrors isSilentRunForShell: a successful idle compaction the thread never shows. */
export const silentRunSql = (alias: string) => `(
  ${alias}.status <> 'failed'
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages prompt
    WHERE prompt.message_id = json_extract(${alias}.payload_json, '$.userMessageId')
      AND ${idleCompactionMessageSql("prompt")}
  ) AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items compaction
    WHERE compaction.thread_id = ${alias}.thread_id AND compaction.run_id = ${alias}.run_id
      AND compaction.type = 'compaction'
      AND compaction.status = 'failed'
  )
)`;

/**
 * Whether a run row can be the thread's presented run, matching latestUnheldRun: not a held
 * queued run, not a cancellation that never started and an earlier run outlived, not silent.
 */
export const presentedRunSql = (alias: string) => `(
  NOT (
    ${alias}.status = 'queued'
    AND json_extract(${alias}.payload_json, '$.queueHeld') IS 1
  )
  AND NOT (
    ${alias}.status = 'cancelled'
    AND json_extract(${alias}.payload_json, '$.startedAt') IS NULL
    AND ${alias}.completed_at IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs earlier
      WHERE earlier.thread_id = ${alias}.thread_id
        AND earlier.ordinal < ${alias}.ordinal
        AND earlier.status <> 'queued'
        AND NOT ${silentRunSql("earlier")}
        AND (
          earlier.completed_at IS NULL
          OR julianday(earlier.completed_at) >= julianday(${alias}.completed_at)
        )
    )
  )
  AND NOT ${silentRunSql(alias)}
)`;

export interface PresentedRunRow {
  readonly runId: string;
  readonly status: string;
  readonly requestedAt: string;
  readonly completedAt: string | null;
}

/** The thread's presented run; binds the thread id once. */
export const PRESENTED_RUN_SQL = `
  SELECT candidate.run_id AS "runId", candidate.status AS "status",
    candidate.requested_at AS "requestedAt", candidate.completed_at AS "completedAt"
  FROM orchestration_v2_projection_runs candidate
  WHERE candidate.thread_id = ? AND ${presentedRunSql("candidate")}
  ORDER BY candidate.ordinal DESC, candidate.run_id DESC
  LIMIT 1
`;

/**
 * The newest active run other than the given one, held queued runs included. Binds the thread id
 * and the excluded run id twice. Reads by status: the ordinal index walks every run of an idle thread.
 */
export const OTHER_ACTIVE_RUN_SQL = `
  SELECT r.run_id AS "runId", r.status AS "status"
  FROM orchestration_v2_projection_runs r
    INDEXED BY orchestration_v2_projection_runs_thread_status_idx
  WHERE r.thread_id = ?
    AND r.status IN (${ACTIVE_RUN_STATUS_SQL})
    AND (? IS NULL OR r.run_id <> ?)
  ORDER BY r.ordinal DESC, r.run_id DESC
  LIMIT 1
`;

/** The approved and latest run rows by primary key. Binds the thread id, then both run ids. */
export const RELEASE_RUN_ROWS_SQL = `
  SELECT run_id AS "runId", ordinal, status
  FROM orchestration_v2_projection_runs
  WHERE thread_id = ? AND run_id IN (?, ?)
`;

/** Whether the thread has an active run, held queued runs included. Binds the thread id. */
export const ACTIVE_RUN_EXISTS_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_thread_status_idx
    WHERE thread_id = ? AND status IN (${ACTIVE_RUN_STATUS_SQL})
  ) AS "active"
`;

/**
 * Deleted threads whose saved checkout ends in the same folder name. `unused` holds the payload of
 * a closed side chat that never ran and whose deletion cleanup finished; binds the leaf suffix twice.
 */
export const DELETED_OWNER_TOMBSTONES_SQL = `
  SELECT json_extract(t.payload_json, '$.worktreePath') AS "deletedWorktree",
    CASE WHEN NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id)
      AND NOT EXISTS (SELECT 1 FROM command_runs c WHERE c.thread_id = t.thread_id)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
        WHERE e.thread_id = t.thread_id AND e.status != 'succeeded')
      AND EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e WHERE e.thread_id = t.thread_id
        AND e.status = 'succeeded' AND e.effect_type IN ('scheduled-tasks.cleanup','terminal.cleanup','preview.cleanup')
        GROUP BY e.command_id HAVING count(DISTINCT e.effect_type) = 3)
      THEN t.payload_json END AS "unused"
  FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NOT NULL
    AND substr(json_extract(t.payload_json, '$.worktreePath'), -length(?)) = ? COLLATE NOCASE
`;

export interface DeletedOwnerTombstone {
  readonly deletedWorktree: string;
  readonly unused: string | null;
}

interface SideChatCandidate {
  readonly deletedAt: unknown;
  readonly projectId: unknown;
  readonly branch: unknown;
  readonly lineage?: {
    readonly sideChat?: unknown;
    readonly relationshipToParent?: unknown;
    readonly rootThreadId?: unknown;
  } | null;
}

/** A deleted owner that may keep its binding: a closed, unused side chat forked from the owner. */
export const isClosedSideChatOf = (
  side: SideChatCandidate,
  owner: { readonly id: string; readonly projectId: string; readonly branch: string | null },
) =>
  side.deletedAt !== null &&
  side.deletedAt !== undefined &&
  side.projectId === owner.projectId &&
  side.branch === owner.branch &&
  side.lineage?.sideChat === true &&
  side.lineage.relationshipToParent === "fork" &&
  side.lineage.rootThreadId === owner.id;

export interface UnlandedWorkMember {
  readonly settledOverride: unknown;
  readonly settledReason: unknown;
  /** Epoch milliseconds, or null. */
  readonly unsettledAt: number | null;
  /** The presented run's requested_at in epoch milliseconds, or null. */
  readonly latestRunRequestedAt: number | null;
}

/** Why a checkout whose work never landed stays: only it holds the uncommitted and ignored files. */
export function unlandedWorkHold(
  group: ReadonlyArray<UnlandedWorkMember>,
  ancestors: ReadonlyArray<UnlandedWorkMember>,
) {
  if (
    [...group, ...ancestors].some(
      (member) => member.settledOverride === "settled" && member.settledReason === "parked",
    )
  )
    return "work is parked" as const;
  // Un-settling drops the parked reason and the activity dates stay old, so until the chat runs
  // again the same files have nothing else keeping them.
  if (
    group.some(
      (member) =>
        member.settledOverride === "active" &&
        member.unsettledAt !== null &&
        (member.latestRunRequestedAt === null || member.latestRunRequestedAt < member.unsettledAt),
    )
  )
    return "reopened and not run since" as const;
  return null;
}

interface LineageMember {
  readonly id: string;
  readonly lineage: {
    readonly relationshipToParent: string | null;
    readonly parentThreadId: string | null;
  };
}

/** Parking a parent keeps its subagents' checkouts too; walks parents once each, cycles included. */
export const subagentAncestors = Effect.fn("WorktreeRelease.subagentAncestors")(function* <
  M extends LineageMember,
  E,
  R,
>(
  members: ReadonlyArray<M>,
  getParent: (
    threadId: NonNullable<M["lineage"]["parentThreadId"]>,
  ) => Effect.Effect<M | null, E, R>,
) {
  const lineage = [...members];
  const seen = new Set(members.map((member) => member.id));
  for (const member of lineage) {
    const parentId = member.lineage.parentThreadId;
    if (member.lineage.relationshipToParent !== "subagent" || parentId === null) continue;
    if (seen.has(parentId)) continue;
    seen.add(parentId);
    const parent = yield* getParent(parentId);
    if (parent !== null) lineage.push(parent);
  }
  return lineage.slice(members.length);
});

// Windows resolves through junctions the way Git does; POSIX follows symlinks.
const realWorkspacePath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const realPath: (
    target: string,
  ) => Effect.Effect<string, PlatformError | WorkspaceLeasePathError> =
    (yield* HostProcess.isWindows) ? existingWorkspacePath : fs.realPath;
  return realPath;
});

/** Real paths of the folders the sweep removes checkouts from; filesystem roots never count. */
export const resolveReleaseRoots = Effect.fnUntraced(function* (
  directories: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = yield* realWorkspacePath;
  const roots: Array<string> = [];
  for (const directory of directories) {
    const root = yield* fs.exists(directory).pipe(
      Effect.flatMap((exists) => (exists ? realPath(directory) : Effect.succeed(null))),
      Effect.orElseSucceed(() => null),
    );
    if (root !== null && path.dirname(root) !== root) roots.push(root);
  }
  return roots;
});

/** Why the sweep refuses to remove a checkout at this path, or null. */
export const worktreePathHold = Effect.fnUntraced(function* (
  worktreePath: string,
  options: {
    readonly roots: ReadonlyArray<string>;
    // A released checkout is recreated from the thread's own layout on resume.
    readonly requireManagedLayout: boolean;
    readonly isManagedWorktreePath: (worktreePath: string) => Effect.Effect<boolean>;
  },
) {
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const realPath = yield* realWorkspacePath;
  const key = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  // Allow symlinked parents, never a symlinked worktree directory.
  const real = yield* realPath(worktreePath);
  const realParent = yield* realPath(path.dirname(worktreePath));
  if (real !== path.join(realParent, path.basename(worktreePath)))
    return "worktree is a symbolic link";
  if (options.requireManagedLayout && !(yield* options.isManagedWorktreePath(worktreePath)))
    return "checkout is outside the managed layout for resuming this thread";
  if (
    !options.roots.some((root) => {
      const relative = path.relative(key(root), key(real));
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      );
    })
  )
    return "outside the managed worktree folder";
  const linked = yield* isLinkedWorktree(worktreePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  );
  if (!linked) return "not a linked worktree";
  return null;
});
