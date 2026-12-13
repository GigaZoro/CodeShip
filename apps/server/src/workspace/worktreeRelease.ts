// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { gitOutputLine } from "@t3tools/shared/git";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2AppThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { STATE_DB_FILENAME, WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import { existingWorkspacePath, resolveWorkspacePath } from "./workspaceLease.ts";
import {
  ACTIVE_RUN_STATUSES,
  DELETED_OWNER_TOMBSTONES_SQL,
  ENDED_INCOMPLETE_RUN_STATUSES,
  OTHER_ACTIVE_RUN_SQL,
  PRESENTED_RUN_SQL,
  isClosedSideChatOf,
  resolveReleaseRoots,
  subagentAncestors,
  unlandedWorkHold,
  worktreePathHold,
  type DeletedOwnerTombstone,
  type PresentedRunRow,
  type UnlandedWorkMember,
} from "./worktreeReleaseEligibility.ts";
import {
  makeIsManagedWorktreePathIn,
  managedWorktreesDirectories,
  sweptWorktreesDirectories,
} from "../worktreesDirectory.ts";
import {
  WorktreeOwnershipError,
  WorktreeOwnershipStore,
  WorktreeReleaseReceiptError,
  decodeReleaseMemberRow,
  decodeReleaseRequest,
  encodeRequest,
  findCaseVariantWorkspaceInDatabase,
  getWorkspaceInDatabase,
  gitObjectIdPattern as oid,
  listBackupsInDatabase,
  listPendingReleasesInDatabase,
  queueReleaseInDatabase,
  releaseDigest,
  releaseReceiptPath,
  rememberBackupInDatabase,
  validateRequest,
  worktreeReleaseName,
  type ReleaseRequest,
  type ReleaseStage,
} from "./WorktreeOwnershipStore.ts";
export {
  decodeReleaseRequest,
  releaseReceiptPath,
  worktreeReleaseName,
  type ReleaseRequest,
} from "./WorktreeOwnershipStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { gitErrorLines } from "../vcs/GitVcsDriverCore.ts";
import { matchesFilesystemIdentity } from "../../../../scripts/lib/worktree-identity.ts";
import { inspectPosixMetadata } from "../../../../scripts/lib/posix-worktree-metadata.ts";
import {
  hasSetupOnlyStatus,
  inspectSetupProof,
  readSetupProof,
  sameSetupFile,
  setupProofName,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import {
  checkWindowsWorktreeFiles,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "../../../../scripts/lib/windows-worktree-files.ts";
import {
  checkoutDirectoryIdentity,
  clearWindowsRemovalLock,
  gitFileIdentity,
  ownsWindowsRemovalLock,
  prepareLinkedWorktreeRemoval,
  removeEmptyWindowsRemovalStage,
  windowsRemovalPlanName,
  windowsRemovalStages,
} from "../vcs/worktreeRemoval.ts";
import {
  familyCheckoutHook,
  familyHookUnavailable,
  pendingFamilyCheckoutHook,
  requireUnstartedFamilyHook,
  settleFamilyCheckoutHook,
  supportsFamilyCheckoutHook,
} from "../vcs/familyWorktreeCheckout.ts";

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
export function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

export interface CheckoutRecoveryOptions {
  readonly followUpAt?: number;
  /** A claimed removal may resume the original checkout only after a read-only verification. */
  readonly original?: Pick<
    ReleaseRequest,
    | "head"
    | "identity"
    | "directoryIdentity"
    | "savedFiles"
    | "savedSetupExtras"
    | "requiresSetupProof"
  > & {
    readonly backupDirectory: string;
  };
  /** The checkout was materialized before setup. Setup may already have edited tracked files. */
  readonly setup?: boolean;
  /** Another thread has a live checkout at a completed release's path. Verify it without repairing it. */
  readonly replacementOf?: string;
}
const encodeCheckoutPaths = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const backupName = /^saved-[a-zA-Z0-9_-]+$/;

const isWorktreeBackup = Effect.fn("WorktreeRelease.isBackup")(function* (
  fs: FileSystem.FileSystem,
  directory: string,
  saved: string,
) {
  return (
    NodePath.dirname(saved) === (yield* existingWorkspacePath(directory)) &&
    backupName.test(NodePath.basename(saved)) &&
    (yield* fs.exists(saved)) &&
    (yield* existingWorkspacePath(saved)) === saved &&
    (yield* fs.stat(saved)).type === "Directory"
  );
});

export const rememberWorktreeBackup = Effect.fn("WorktreeRelease.rememberBackup")(function* (
  request: ReleaseRequest,
  dbPath?: string,
) {
  if (request.savedFiles === undefined) return false;
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  if (Option.isSome(store)) {
    return yield* store.value.rememberBackup(request);
  }
  if (dbPath !== undefined) {
    return yield* rememberBackupInDatabase(dbPath, request);
  }
  return yield* new WorktreeOwnershipError({
    operation: "rememberWorktreeBackup",
    worktreePath: request.worktreePath,
    detail: "WorktreeOwnershipStore or dbPath is required to persist worktree backup metadata.",
  });
});

export const listWorktreeBackups = Effect.fn("WorktreeRelease.listBackups")(function* (
  stateDir: string,
  dbPath?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = NodePath.join(stateDir, WORKTREE_RELEASE_DIRECTORY);
  if (!(yield* fs.exists(directory))) return [];
  const root = yield* existingWorkspacePath(directory);
  const names = yield* fs.readDirectory(root);
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  const backupRows = Option.isSome(store)
    ? yield* store.value.listBackups()
    : yield* listBackupsInDatabase(dbPath ?? NodePath.join(stateDir, STATE_DB_FILENAME)).pipe(
        Effect.orElseSucceed(() => []),
      );
  const bySavedFiles = new Map(backupRows.map((row) => [row.savedFiles, row]));
  const entries = [];
  for (const name of names.filter((name) => backupName.test(name)).sort()) {
    const savedFiles = NodePath.join(root, name);
    const directoryExists = yield* existingWorkspacePath(savedFiles).pipe(
      Effect.flatMap((real) =>
        real === savedFiles
          ? fs.stat(real).pipe(Effect.map((stat) => stat.type === "Directory"))
          : Effect.succeed(false),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!directoryExists) continue;
    const record = bySavedFiles.get(savedFiles);
    entries.push({
      savedFiles,
      threadId: record?.threadId ?? null,
      runId: record?.runId ?? null,
      worktreePath: record?.worktreePath ?? null,
      savedAllocatedBytes: record?.savedAllocatedBytes ?? null,
    });
  }
  return entries;
});

export const WORKTREE_RELEASE_EXIT_CODES = {
  QUEUED: 0,
  REFUSED: 1,
  QUEUED_HELD: 2,
} as const;

const WorktreeReleaseHoldSeverity = Schema.Literals(["refuse", "held", "wait"]);

export const WorktreeReleaseHoldItem = Schema.Struct({
  code: Schema.String,
  severity: WorktreeReleaseHoldSeverity,
  reason: Schema.String,
  fix: Schema.optional(Schema.String),
  count: Schema.optional(Schema.Int),
});
export type WorktreeReleaseHoldItem = typeof WorktreeReleaseHoldItem.Type;

const formatReleaseHolds = (holds: ReadonlyArray<WorktreeReleaseHoldItem>) =>
  holds
    .map((hold) =>
      hold.fix
        ? `- [${hold.code}] ${hold.reason}\n  Fix: ${hold.fix}`
        : `- [${hold.code}] ${hold.reason}`,
    )
    .join("\n");

const formatReleaseErrorBody = (prefix: string, holds: ReadonlyArray<WorktreeReleaseHoldItem>) => {
  if (holds.length === 1) {
    const [only] = holds;
    return only!.fix
      ? `${prefix}: [${only!.code}] ${only!.reason}\n  Fix: ${only!.fix}`
      : `${prefix}: [${only!.code}] ${only!.reason}`;
  }
  return `${prefix} (${holds.length} issues):\n${formatReleaseHolds(holds)}`;
};

export class WorktreeReleaseRefusedError extends Schema.TaggedError<WorktreeReleaseRefusedError>()(
  "WorktreeReleaseRefusedError",
  { holds: Schema.Array(WorktreeReleaseHoldItem) },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = WORKTREE_RELEASE_EXIT_CODES.REFUSED;

  override get message(): string {
    return formatReleaseErrorBody("Refused worktree release (not queued)", this.holds);
  }
}

export class WorktreeReleaseHeldError extends Schema.TaggedError<WorktreeReleaseHeldError>()(
  "WorktreeReleaseHeldError",
  {
    file: Schema.String,
    holds: Schema.Array(WorktreeReleaseHoldItem),
    waits: Schema.Array(WorktreeReleaseHoldItem),
    savedFiles: Schema.optional(Schema.String),
    savedAllocatedBytes: Schema.optional(Schema.Number),
  },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = WORKTREE_RELEASE_EXIT_CODES.QUEUED_HELD;

  override get message(): string {
    const notes =
      this.waits.length === 0
        ? ""
        : `\n${this.waits.map((wait) => `Note [${wait.code}]: ${wait.reason}`).join("\n")}`;
    return `${formatReleaseErrorBody(`Queued worktree release in ${this.file}, but the sweep will hold it (not yet removed)`, this.holds)}${notes}`;
  }
}

export class WorktreeReleaseIoError extends Schema.TaggedError<WorktreeReleaseIoError>()(
  "WorktreeReleaseIoError",
  { operation: Schema.String, path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Worktree release could not ${this.operation} at ${this.path}.`;
  }
}

const isWorktreeReleaseIoError = Schema.is(WorktreeReleaseIoError);

const releaseIoError = (operation: string, path: string) => (cause: unknown) =>
  new WorktreeReleaseIoError({ operation, path, cause });

const lstatReleaseEntry = (file: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.lstat(file),
    catch: releaseIoError("inspect", file),
  });

// Use on-disk spelling for aliases, including Windows short names. A removed checkout still has a receipt.
export const releasePath = (cwd: string) =>
  resolveWorkspacePath(cwd).pipe(Effect.timeout("5 seconds"));

export const hasNonDirectoryParent = (error: { readonly cause?: unknown }) =>
  error.cause instanceof Error && "code" in error.cause && error.cause.code === "ENOTDIR";

const staleReleaseAgeMs = 24 * 60 * 60 * 1000;

export const readWorktreeReleaseQueueHealth = Effect.fn("WorktreeRelease.queueHealth")(function* (
  stateDir: string,
  dbPath?: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  const pending = Option.isSome(store)
    ? yield* store.value.listPendingReleases()
    : yield* listPendingReleasesInDatabase(dbPath ?? NodePath.join(stateDir, STATE_DB_FILENAME));
  return pending.map((row) => {
    const queuedAt = row.queuedAt ?? row.updatedAt;
    const queuedAtMs = Date.parse(queuedAt);
    const ageMs = Number.isFinite(queuedAtMs) ? Math.max(0, now - queuedAtMs) : 0;
    return {
      file: worktreeReleaseName(row.canonicalPath),
      queuedAt,
      ageMs,
      stale: ageMs >= staleReleaseAgeMs,
      worktreePath: row.canonicalPath,
      reason: row.holdReason ?? "Awaiting inspection",
    };
  });
});

export const summarizeWorktreeReleaseQueue = (
  pending: Effect.Success<ReturnType<typeof readWorktreeReleaseQueueHealth>>,
) => ({
  pendingCount: pending.length,
  staleCount: pending.filter((entry) => entry.stale).length,
  oldestPendingAgeMs:
    pending.length === 0
      ? null
      : pending.reduce((oldest, entry) => Math.max(oldest, entry.ageMs), 0),
});

// Historical bindings below a regular file cannot identify a checkout. Other inspection failures must hold a release.
export const observedCheckoutPath = (cwd: string) =>
  releasePath(cwd).pipe(Effect.catchIf(hasNonDirectoryParent, () => Effect.succeed(null)));

const releasePathRelations = Effect.map(HostProcess.isWindows, (isWindows) => {
  const key = (target: string) => {
    const resolved = NodePath.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = NodePath.relative(key(root), key(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative)
    );
  };
  return { key, inside };
});

/** Whether a saved checkout path is the release root or inside it, as given or resolved. */
export const usesReleasePath = Effect.fnUntraced(function* (root: string, candidate: string) {
  const { key, inside } = yield* releasePathRelations;
  const cwd = NodePath.resolve(candidate);
  if (key(cwd) === key(root) || inside(root, cwd)) return true;
  const real = yield* observedCheckoutPath(cwd);
  return real !== null && (key(real) === key(root) || inside(root, real));
});

const overlapsResolvedPath = Effect.fnUntraced(function* (root: string, canonical: string | null) {
  const { key, inside } = yield* releasePathRelations;
  return (
    canonical !== null &&
    (key(canonical) === key(root) || inside(root, canonical) || inside(canonical, root))
  );
});

/** Whether another thread's saved checkout is the release root, inside it, or contains it. */
export const overlapsReleasePath = (root: string, stored: string) =>
  observedCheckoutPath(NodePath.resolve(stored)).pipe(
    Effect.flatMap((canonical) => overlapsResolvedPath(root, canonical)),
  );

// Git may store a symlinked ancestor. A symlink at the checkout itself is never an owner binding.
export const sameReleaseCheckout = (stored: string, canonical: string) => {
  if (!NodePath.isAbsolute(stored) || NodePath.resolve(stored) !== stored)
    return Effect.succeed(false);
  if (stored === canonical) return Effect.succeed(true);
  if (NodePath.basename(stored) !== NodePath.basename(canonical)) return Effect.succeed(false);
  return releaseReceiptPath(stored).pipe(
    Effect.map((checkout) => checkout === canonical),
    Effect.orElseSucceed(() => false),
  );
};

const RECOVERY_RELEASE_STAGES: ReadonlyArray<ReleaseStage> = [
  "restoring",
  "releasing",
  "released",
  "setup",
];

type RestoreThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "projectId" | "worktreePath" | "branch"
>;

export const releasedWorktree = Effect.fn("WorktreeRelease.readReceipt")(function* <E, E2>(
  canonical: string,
  thread: RestoreThread,
  getParent: (id: ThreadId) => Effect.Effect<RestoreThread | null, E>,
  checkoutExists: boolean,
  verifyReplacement: (identity: string) => Effect.Effect<void, E2>,
  dbPath?: string,
) {
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  if (Option.isNone(store) && dbPath === undefined) {
    return yield* new WorktreeOwnershipError({
      operation: "releasedWorktree",
      worktreePath: canonical,
      detail: "WorktreeOwnershipStore or dbPath is required to verify worktree release state.",
    });
  }
  const variant = Option.isSome(store)
    ? yield* store.value.findCaseVariantWorkspace(canonical, RECOVERY_RELEASE_STAGES)
    : yield* findCaseVariantWorkspaceInDatabase(dbPath!, canonical, RECOVERY_RELEASE_STAGES);
  if (variant !== null)
    return yield* new GitCommandError({
      operation: "WorktreeRelease.readReceipt",
      command: "restore",
      cwd: canonical,
      detail: `A release record reserves this checkout under another path spelling: ${variant.canonicalPath}`,
    });
  const row = Option.isSome(store)
    ? yield* store.value.getWorkspace(canonical)
    : yield* getWorkspaceInDatabase(dbPath!, canonical);
  if (
    row === null ||
    row.releaseStage === null ||
    !RECOVERY_RELEASE_STAGES.includes(row.releaseStage)
  ) {
    return null;
  }
  if (row.requestJson === null) {
    return yield* new WorktreeReleaseReceiptError({ receipt: canonical });
  }
  const contents = row.requestJson;
  const request = yield* decodeReleaseRequest(contents).pipe(
    Effect.mapError(() => new WorktreeReleaseReceiptError({ receipt: canonical })),
  );
  if (request.worktreePath !== canonical) {
    return yield* new WorktreeReleaseReceiptError({ receipt: canonical });
  }
  const stage = row.releaseStage;
  const result = { request, contents, stage, workspace: row };
  if (request.branch === thread.branch) {
    if (!request.family) {
      if (request.threadId === thread.id) return result;
    } else {
      // Forks copy the source checkout. Roots, paths or branches alone can also belong to strangers.
      const members = new Map(request.family.map((member) => [member.threadId, member]));
      const seen = new Set<ThreadId>();
      let current: RestoreThread | null = thread;
      while (current && !seen.has(current.id) && current.projectId === thread.projectId) {
        const member = members.get(current.id);
        if (member?.projectId === thread.projectId) return result;
        const { parentThreadId, relationshipToParent, rootThreadId }: RestoreThread["lineage"] =
          current.lineage;
        if (
          parentThreadId === null ||
          (relationshipToParent !== "fork" && relationshipToParent !== "subagent") ||
          rootThreadId !== request.threadId ||
          current.branch !== request.branch ||
          current.worktreePath === null ||
          (yield* releaseReceiptPath(current.worktreePath)) !== canonical
        )
          break;
        const parentMember = members.get(parentThreadId);
        if (
          parentMember?.projectId === thread.projectId &&
          parentMember.lineage.rootThreadId === rootThreadId
        )
          return result;
        seen.add(current.id);
        current = yield* getParent(parentThreadId);
        if (current?.id !== parentThreadId) break;
      }
    }
  }
  if (
    stage === "released" &&
    checkoutExists &&
    thread.id !== request.threadId &&
    thread.lineage.rootThreadId !== request.threadId &&
    !request.family?.some(
      (member) =>
        member.threadId === thread.id || member.threadId === thread.lineage.parentThreadId,
    )
  ) {
    if (
      request.branch !== thread.branch ||
      (request.family
        ? request.family.every((member) => member.projectId !== thread.projectId)
        : yield* getParent(request.threadId).pipe(
            Effect.map(
              (owner) => owner?.id === request.threadId && owner.projectId !== thread.projectId,
            ),
          ))
    ) {
      yield* verifyReplacement(request.identity);
      return null;
    }
  }
  return yield* new GitCommandError({
    operation: "WorktreeRelease.readReceipt",
    command: "restore",
    cwd: canonical,
    detail: "This thread does not own the released checkout.",
  });
});

// A network volume stamps new files with its server's clock.
const CHECKOUT_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const pointerStamp = /^(?:v2|0|[1-9]\d*)\/([1-9]\d*\/(0|[1-9]\d*))\/(?:0|[1-9]\d*)$/;

// Git writes a linked checkout's pointer file before any of its files, so no work inside the
// checkout predates it. Null when the volume records no creation time.
export const checkoutActivityFloor = (identity: string) => {
  const birth = pointerStamp.exec(identity)?.[2];
  return birth === undefined || birth === "0"
    ? null
    : DateTime.formatIso(
        DateTime.makeUnsafe(Number(BigInt(birth) / 1_000_000n) - CHECKOUT_CLOCK_SKEW_MS),
      );
};

const readGitWithStatus = Effect.fn("WorktreeRelease.readGitWithStatus")(function* (
  cwd: string,
  args: string[],
  options: {
    readonly maxOutputBytes?: number;
    readonly stdin?: string;
    readonly allowedExitCodes?: ReadonlyArray<number>;
  } = {},
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const allowNonZeroExit = (options.allowedExitCodes?.length ?? 0) > 0;
  const result = yield* git.execute({
    operation: "WorktreeRelease.inspect",
    cwd,
    args: [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      ...args,
    ],
    maxOutputBytes: options.maxOutputBytes ?? 4 * 1024 * 1024,
    ...(allowNonZeroExit ? { allowNonZeroExit: true } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
  const stderr = result.stderr.trim();
  const exitAllowed =
    result.exitCode === 0 || (options.allowedExitCodes?.includes(result.exitCode) ?? false);
  if (result.stdoutTruncated || result.stderrTruncated || stderr !== "" || !exitAllowed) {
    const gitLines = gitErrorLines(stderr);
    return yield* new GitCommandError({
      operation: "WorktreeRelease.inspect",
      command: args[0]!,
      cwd,
      detail: "Incomplete Git inspection",
      stderrLength: result.stderr.length,
      ...(gitLines === "" ? {} : { diagnostics: `Git said: ${gitLines}` }),
    });
  }
  return result;
});

const readGit = Effect.fn("WorktreeRelease.readGit")(function* (
  cwd: string,
  args: string[],
  options: { readonly maxOutputBytes?: number; readonly stdin?: string } = {},
) {
  return (yield* readGitWithStatus(cwd, args, options)).stdout;
});

const trackedIndex = (cwd: string) =>
  readGit(cwd, ["ls-files", "-v", "--stage", "-z"], { maxOutputBytes: 64 * 1024 * 1024 });

export const trackedPosixMetadataHold = Effect.fn("WorktreeRelease.trackedPosixMetadataHold")(
  function* (cwd: string, index?: string, options?: { readonly allowFlagged?: boolean }) {
    if (windowsSetupHost) return null;
    const records = index ?? (yield* trackedIndex(cwd));
    const symlinks = options?.allowFlagged
      ? (yield* readGit(cwd, [
          "config",
          "--type=bool",
          "--default=true",
          "core.symlinks",
        ])).trim() !== "false"
      : undefined;
    return yield* Effect.tryPromise({
      try: (signal) =>
        inspectPosixMetadata(
          cwd,
          {
            tracked: records,
            ...(symlinks !== undefined ? { allowFlagged: true, symlinks } : {}),
          },
          signal,
        ),
      catch: releaseIoError("inspect tracked POSIX metadata", cwd),
    }).pipe(
      Effect.map((evidence) =>
        evidence
          ? null
          : "tracked POSIX metadata could not be preserved (incomplete inspector report)",
      ),
      Effect.catch((error) =>
        Effect.succeed(
          failedCheckHold(
            "tracked POSIX metadata could not be preserved",
            "inspecting tracked POSIX metadata",
            error,
          ),
        ),
      ),
    );
  },
  Effect.catch((error) =>
    Effect.succeed(
      Cause.isTimeoutError(error)
        ? "reading the worktree index timed out"
        : "tracked POSIX metadata could not be preserved (could not read worktree index)",
    ),
  ),
);

// Branch deletion also removes the repository-local base settings, including the key used by older checkouts.
export const readReleasedBranchBase = Effect.fn("WorktreeRelease.readBranchBase")(function* (
  cwd: string,
  branch: string,
) {
  const read = Effect.fn("WorktreeRelease.readBaseConfig")(function* (property: string) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const key = `branch.${branch}.${property}`;
    const result = yield* git.execute({
      operation: "WorktreeRelease.readBranchBase",
      cwd,
      args: [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "config",
        "--local",
        "--null",
        "--get-all",
        key,
      ],
      maxOutputBytes: 4 * 1024 * 1024,
      allowNonZeroExit: true,
    });
    if (
      result.stdoutTruncated ||
      result.stderrTruncated ||
      result.stderr.trim() ||
      (result.exitCode !== 0 && result.exitCode !== 1)
    )
      return yield* new GitCommandError({
        operation: "WorktreeRelease.readBranchBase",
        cwd,
        command: "git config",
        detail: `Could not read ${key}.`,
      });
    if (result.exitCode === 1 && result.stdout === "") return null;
    const values = result.stdout.split("\0");
    if (result.exitCode !== 0 || values.pop() !== "" || values.length !== 1 || !values[0])
      return yield* new GitCommandError({
        operation: "WorktreeRelease.readBranchBase",
        cwd,
        command: "git config",
        detail: `${key} must have exactly one nonempty value.`,
      });
    return values[0]!;
  });
  const [name, ref, legacyName] = yield* Effect.all(
    [read("t3-merge-base"), read("t3-merge-base-ref"), read("gh-merge-base")],
    { concurrency: "unbounded" },
  );
  return { name, ref, ...(legacyName ? { legacyName } : {}) };
});

const stagedWindowsCheckout = Effect.fn("WorktreeRelease.stagedWindowsCheckout")(function* (
  projectRoot: string,
  request: ReleaseRequest,
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = request.worktreePath;
  for (const stage of windowsRemovalStages(cwd, request.identity)) {
    if (!(yield* fs.exists(stage)) || (yield* existingWorkspacePath(stage)) !== stage) continue;
    if (
      request.directoryIdentity &&
      !matchesFilesystemIdentity(yield* checkoutDirectoryIdentity(stage), request.directoryIdentity)
    )
      continue;
    const pointer = NodePath.join(stage, ".git");
    if (
      !(yield* fs.exists(pointer)) ||
      !matchesFilesystemIdentity(yield* gitFileIdentity(pointer), request.identity)
    )
      continue;
    const line = gitOutputLine(yield* fs.readFileString(pointer));
    if (!line.startsWith("gitdir: ")) continue;
    const registered = NodePath.resolve(cwd, line.slice(8));
    if (!(yield* fs.exists(registered))) continue;
    const admin = yield* existingWorkspacePath(registered);
    const common = yield* existingWorkspacePath(
      gitOutputLine(
        yield* readGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      ),
    );
    if (NodePath.relative(NodePath.dirname(admin), NodePath.join(common, "worktrees")) !== "")
      continue;
    const back = gitOutputLine(yield* fs.readFileString(NodePath.join(admin, "gitdir")));
    if (NodePath.relative(NodePath.resolve(admin, back), NodePath.join(cwd, ".git")) !== "")
      continue;
    // As in worktreeRegistration: callers read this admin folder for locks and the removal plan.
    yield* (yield* GitVcsDriver.GitVcsDriver).awaitWorktreeIndexRefresh(admin);
    return { stage, pointer, admin, common };
  }
  return null;
});

export const finishWindowsSetupRemoval = Effect.fn("WorktreeRelease.finishWindowsSetupRemoval")(
  function* (projectRoot: string, request: ReleaseRequest, receipt: string) {
    if ((request.savedFiles && !request.savedSetupExtras) || !(yield* HostProcess.isWindows))
      return false;
    const staged = yield* stagedWindowsCheckout(projectRoot, request);
    if (!staged) return false;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(NodePath.join(staged.admin, windowsRemovalPlanName)))) return false;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const operation = "WorktreeRelease.finishWindowsSetupRemoval";
    const context = yield* Effect.context<
      GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
    >();
    const verifyReleaseHistory = Effect.gen(function* () {
      const history = yield* releaseHistory({
        request,
        projectRoot,
        cwd: staged.stage,
        admin: staged.admin,
        common: staged.common,
        staged: true,
      });
      if (typeof history === "string")
        return yield* new GitCommandError({
          operation,
          command: "git rev-list",
          cwd: request.worktreePath,
          detail: history,
        });
    }).pipe(Effect.provide(context));
    const remove = yield* prepareLinkedWorktreeRemoval({
      operation,
      cwd: projectRoot,
      worktreePath: request.worktreePath,
      force: false,
      release: { ...request, setupReceiptHash: releaseDigest(receipt) },
      resume: true,
      verifyReleaseHistory,
      execute: git.execute,
      awaitIndexRefresh: git.awaitWorktreeIndexRefresh,
      run: (args) => git.execute({ operation, cwd: projectRoot, args, timeoutMs: 300_000 }),
    });
    yield* remove;
    return true;
  },
);

// A staged checkout has its original pointer and may be missing tracked files after a process stop.
export const restoreStagedWindowsCheckout = Effect.fn(
  "WorktreeRelease.restoreStagedWindowsCheckout",
)(function* (projectRoot: string, request: ReleaseRequest) {
  if (!(yield* HostProcess.isWindows)) return false;
  const fs = yield* FileSystem.FileSystem;
  const cwd = request.worktreePath;
  if (yield* fs.exists(cwd)) {
    const original = yield* registeredReleaseCheckout(request, projectRoot);
    if (typeof original !== "string") yield* clearWindowsRemovalLock(original.admin);
    return true;
  }
  const staged = yield* stagedWindowsCheckout(projectRoot, request);
  if (!staged) return false;
  const { stage, pointer, admin } = staged;
  if (yield* fs.exists(NodePath.join(admin, windowsRemovalPlanName))) return false;
  const stagedGit = (args: string[], options: Parameters<typeof readGit>[2] = {}) =>
    readGit(stage, ["--git-dir", admin, "--work-tree", stage, ...args], {
      maxOutputBytes: 64 * 1024 * 1024,
      ...options,
    });
  const branchRef = "refs/heads/" + request.branch;
  const binding = gitOutputLine(
    yield* stagedGit(["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]),
  ).split(/\r?\n/);
  const adminFiles = yield* fs.readDirectory(admin);
  if (
    adminFiles.some((name) => name.endsWith(".lock")) ||
    (adminFiles.includes("locked") && !(yield* ownsWindowsRemovalLock(admin))) ||
    binding.length !== 2 ||
    binding[0] !== request.head ||
    binding[1] !== branchRef ||
    gitOutputLine(yield* stagedGit(["symbolic-ref", "--no-recurse", "HEAD"])) !== branchRef
  )
    return false;
  if (!adminFiles.includes("locked"))
    yield* fs.link(NodePath.join(admin, "gitdir"), NodePath.join(admin, "locked"));
  const tracked = yield* stagedGit(["ls-files", "-v", "-z"]);
  if (tracked.split("\0").some((record) => record && !record.startsWith("H "))) return false;
  const stagedStatus = (untracked: "no" | "normal") =>
    stagedGit([
      "status",
      "--porcelain=v1",
      "-z",
      `--untracked-files=${untracked}`,
      "--ignore-submodules=none",
      "--no-renames",
    ]);
  const changes = yield* stagedStatus("no");
  if (changes) {
    if (!changes.endsWith("\0")) return false;
    const entries = changes.slice(0, -1).split("\0");
    if (
      entries.some((entry) => !entry.startsWith(" D ") || entry.includes("\uFFFD")) ||
      (yield* stagedGit(["ls-files", "--killed", "-z"])) ||
      (yield* fs.exists(cwd)) ||
      !matchesFilesystemIdentity(yield* gitFileIdentity(pointer), request.identity)
    )
      return false;
    yield* stagedGit(["diff-index", "--cached", "--quiet", request.head, "--"]);
    // Git must leave an entry written by the owner during recovery intact.
    yield* stagedGit(["checkout-index", "-z", "--stdin"], {
      stdin: entries.map((entry) => entry.slice(3) + "\0").join(""),
    });
  }
  // Classify untracked files with the tracked ignore rules restored.
  if (
    (yield* stagedStatus("normal")) ||
    (yield* fs.exists(cwd)) ||
    !matchesFilesystemIdentity(yield* gitFileIdentity(pointer), request.identity)
  )
    return false;
  yield* fs.rename(stage, cwd);
  yield* clearWindowsRemovalLock(admin);
  return typeof (yield* registeredReleaseCheckout(request, projectRoot)) !== "string";
});

export const missingReleaseRegistrationHold = Effect.fn("WorktreeRelease.missingRegistrationHold")(
  function* (projectRoot: string, request: ReleaseRequest) {
    const cwd = request.worktreePath;
    const resolved = yield* releasePath(cwd);
    if (NodePath.relative(cwd, resolved) !== "") return "checkout path changed during removal";
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(cwd)) return "checkout path reappeared during removal";
    const listing = yield* readGit(projectRoot, ["worktree", "list", "--porcelain", "-z"]);
    const records = listing.split("\0\0").filter(Boolean);
    if (!records.length) return "cannot verify Git worktree registrations";
    let branchRegistered = false;
    for (const record of records) {
      const [name, ...fields] = record.split("\0");
      if (!name?.startsWith("worktree ")) return "cannot verify Git worktree registrations";
      if (NodePath.relative(cwd, name.slice("worktree ".length)) === "")
        return "Git still lists the missing checkout path. Inspect its registration with git worktree list --porcelain";
      if (fields.includes("branch refs/heads/" + request.branch)) branchRegistered = true;
    }
    if (branchRegistered)
      return "Git lists the requested branch under a different path spelling. Check git worktree list --porcelain for a moved checkout or path alias";
    return null;
  },
);

// An interrupted Git removal is complete only when both the checkout and its registration are gone.
export const finishInterruptedRemoval = Effect.fn("WorktreeRelease.finishInterruptedRemoval")(
  function* (projectRoot: string, request: ReleaseRequest, claimed = true) {
    const registration = yield* missingReleaseRegistrationHold(projectRoot, request);
    if (registration !== null) return registration;
    if (!claimed) {
      if (request.requiresSetupProof || request.savedSetupExtras)
        return "missing checkout has setup output that could not be verified";
      const common = gitOutputLine(
        yield* readGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      );
      const repositoryHold = yield* releaseRepositoryHold(request, projectRoot, common);
      if (repositoryHold) return repositoryHold;
      const anchors = yield* releaseAnchors(request, (args) => readGit(projectRoot, args));
      if (typeof anchors === "string") return anchors;
      if (
        (yield* readGit(projectRoot, [
          "rev-list",
          "--max-count=1",
          request.head,
          "--not",
          ...anchors,
        ])).trim()
      )
        return "requested commit is outside the durable ref";
    }
    if (yield* HostProcess.isWindows) {
      const fs = yield* FileSystem.FileSystem;
      for (const stage of windowsRemovalStages(request.worktreePath, request.identity)) {
        if (
          (yield* fs.exists(stage)) &&
          (!claimed ||
            !(yield* removeEmptyWindowsRemovalStage(
              stage,
              request.identity,
              request.directoryIdentity,
            )))
        )
          return "staged checkout has remaining files that require its owner";
      }
    }
    return null;
  },
);

const worktreeStatus = (cwd: string) =>
  readGit(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--ignored=matching",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);

const runFile = NodeUtil.promisify(NodeChildProcess.execFile);
type BackupCapture = {
  pending: Promise<void>;
  inodes: Set<string>;
  allocatedBytes: number;
};

async function allCompleted<A>(tasks: Promise<A>[]) {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function verifySavedLink(source: string, target: string) {
  const [original, copy] = await Promise.all([
    NodeFSP.lstat(source, { bigint: true }),
    NodeFSP.lstat(target, { bigint: true }),
  ]);
  if (
    (!original.isFile() && !original.isSymbolicLink()) ||
    original.ino === 0n ||
    original.ino !== copy.ino ||
    original.dev !== copy.dev ||
    original.nlink < 2n ||
    copy.nlink < 2n
  )
    throw new Error("Ignored file has no matching retained link");
}

async function verifySavedDirectories(
  platform: NodeJS.Platform,
  cwd: string,
  saved: string,
  pairs: ReadonlyArray<{ source: string; target: string }>,
  signal: AbortSignal,
) {
  if (pairs.length === 0 || platform === "win32") return;
  const options = { signal, timeout: 30_000 };
  // Each mismatch names itself and a failed probe keeps its own error, so a kept checkout can be diagnosed.
  const verify = async () => {
    if (platform === "darwin") {
      // -f keeps source/backup pairs in argument order. -b escapes embedded newlines in names.
      const paths = pairs.flatMap(({ source, target }) => [source, target]);
      const { stdout, stderr } = await runFile("/bin/ls", ["-ldfnObe@", ...paths], options);
      if (stderr) throw new Error(`Directory listing reported: ${stderr.trimEnd()}`);
      const lines = stdout.trimEnd().split("\n");
      let line = 0;
      const readProvenanceSize = () => {
        const entry = /^d[rwxstST-]{9}(@?) +\d+ +\d+ +\d+ +- +/.exec(lines[line++] ?? "");
        if (!entry) throw new Error("Unverified directory flags or ACL");
        if (!entry[1]) return null;
        // Darwin ls aligns the attribute size with the widest size in this batch.
        const attr = /^\tcom\.apple\.provenance\t *(\d+) *$/.exec(lines[line++] ?? "");
        if (!attr) throw new Error("Unverified directory attribute");
        return attr[1];
      };
      const stamped: string[] = [];
      for (const { source } of pairs) {
        const size = readProvenanceSize();
        if (readProvenanceSize() !== size)
          throw new Error("Saved directory provenance size differs");
        if (size !== null) stamped.push("./" + NodePath.relative(cwd, source));
      }
      if (line !== lines.length) throw new Error("Unexpected directory listing");
      if (!stamped.length) return;
      // macOS can give both new directories a provenance attribute. Compare all bytes at
      // identical relative names. A different stamp, an extra attribute or an ACL keeps the tree.
      const readValues = (directory: string) =>
        runFile("/usr/bin/xattr", ["-px", "com.apple.provenance", ...stamped], {
          ...options,
          cwd: directory,
          encoding: "buffer",
        });
      const [original, backup] = await Promise.all([readValues(cwd), readValues(saved)]);
      if (original.stderr.length || backup.stderr.length) {
        const readErrors = Buffer.concat([original.stderr, backup.stderr]).toString().trimEnd();
        throw new Error(`Directory attribute read reported: ${readErrors || "blank output"}`);
      }
      if (!original.stdout.equals(backup.stdout))
        throw new Error("Saved directory provenance differs");
      return;
    }
    if (platform !== "linux") throw new Error(`Unsupported platform ${platform}`);
    const directories = pairs.map(({ source }) => source);
    // After dropping timestamps and long path records, any PAX header carries unsupported metadata.
    const { stdout, stderr } = await runFile(
      "/bin/tar",
      [
        "--create",
        "--file=-",
        "--format=pax",
        "--xattrs",
        "--acls",
        "--selinux",
        "--no-recursion",
        "--pax-option=delete=atime,delete=ctime,delete=mtime,delete=path",
        "-C",
        "/",
        ...directories.map((directory) => "." + directory),
      ],
      { ...options, encoding: "buffer", env: { ...process.env, TAR_OPTIONS: "" } },
    );
    if (stderr.length)
      throw new Error(`Directory archive reported: ${stderr.toString().trimEnd()}`);
    const end = directories.length * 512;
    if (
      stdout.length < end + 512 ||
      !directories.every((_, index) => stdout[index * 512 + 156] === 53) ||
      !stdout.subarray(end, end + 512).every((byte) => byte === 0)
    )
      throw new Error("Directory carries extended attributes, ACLs or SELinux labels");
  };
  await verify().catch((cause: unknown) => {
    throw new Error("Ignored directory metadata cannot be preserved", { cause });
  });
}

// Only unlink a staged name while the source still owns the same inode. Never recursively remove a backup.
async function discardUnpublished(source: string, saved: string): Promise<void> {
  if ((await NodeFSP.realpath(saved)) !== saved || (await NodeFSP.realpath(source)) !== source)
    throw new Error("Backup directory changed");
  const entries = await NodeFSP.readdir(saved, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.includes("\uFFFD")) throw new Error("Uninspectable backup name");
    const original = NodePath.join(source, entry.name);
    const target = NodePath.join(saved, entry.name);
    if (entry.isDirectory()) await discardUnpublished(original, target);
    else {
      await verifySavedLink(original, target);
      await NodeFSP.unlink(target);
    }
  }
  await NodeFSP.rmdir(saved);
}

// A second hard link preserves the file itself, including its metadata and alternate streams.
// Capture never opens file contents or follows directory symlinks.
const inspectIgnored = Effect.fn("WorktreeRelease.inspectIgnored")(function* (
  cwd: string,
  savedFiles: string,
  status: string,
  operation?: BackupCapture | "verify-original",
) {
  const capture = typeof operation === "object" ? operation : undefined;
  const platform = yield* HostProcess.Platform;
  const saved = yield* existingWorkspacePath(savedFiles);
  if (saved !== savedFiles || saved === cwd || saved.startsWith(cwd + NodePath.sep)) return false;
  const pending: string[] = [];
  for (const record of status.split("\0").filter(Boolean)) {
    if (!record.startsWith("!! ")) continue;
    const name = record.slice(3).replace(/\/$/, "");
    if (
      name.includes("\uFFFD") ||
      NodePath.isAbsolute(name) ||
      name
        .split(/[\\/]/)
        .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
    )
      return false;
    pending.push(name);
  }
  if (operation === "verify-original") {
    // A whole captured root can disappear before Git removes its registration. Only compare
    // backup names here: a parent created to hold a nested cache also contains installed files in cwd.
    const parents = new Map<string, Set<string>>([[saved, new Set()]]);
    for (const name of pending) {
      let item = NodePath.join(saved, name);
      while (item !== saved) {
        const parent = NodePath.dirname(item);
        const names = parents.get(parent) ?? new Set<string>();
        const child = NodePath.basename(item);
        if (names.has(child)) break;
        names.add(child);
        parents.set(parent, names);
        item = parent;
      }
    }
    for (const [parent, expected] of parents) {
      if ((yield* existingWorkspacePath(parent)) !== parent) return false;
      const actual = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parent),
        catch: releaseIoError("read directory", parent),
      });
      if (actual.length !== expected.size || actual.some((name) => !expected.has(name)))
        return false;
    }
  }
  let count = 0;
  while (pending.length) {
    const batch = pending.splice(-64);
    const results = yield* Effect.tryPromise({
      try: (signal) => {
        const symlinks = new Map<string, string[]>();
        const directories: Array<{ source: string; target: string; stat: NodeFS.BigIntStats }> = [];
        const work = allCompleted(
          batch.map(async (name) => {
            const source = NodePath.join(cwd, name);
            const target = NodePath.join(saved, name);
            const sourceParent = NodePath.dirname(source);
            const targetParent = NodePath.dirname(target);
            if ((await NodeFSP.realpath(sourceParent)) !== sourceParent)
              throw new Error("Source directory changed");
            if (capture) await NodeFSP.mkdir(targetParent, { recursive: true, mode: 0o700 });
            if ((await NodeFSP.realpath(targetParent)) !== targetParent)
              throw new Error("Saved directory changed");
            const original = await NodeFSP.lstat(source, { bigint: true });
            if (original.isDirectory()) {
              if (capture) await NodeFSP.mkdir(target, { recursive: true, mode: 0o700 });
              if (
                (await NodeFSP.realpath(target)) !== target ||
                !(await NodeFSP.lstat(target)).isDirectory()
              )
                throw new Error("Missing saved directory");
              directories.push({ source, target, stat: original });
              const children = await NodeFSP.readdir(source);
              if (operation === "verify-original") {
                const savedChildren = new Set(await NodeFSP.readdir(target));
                if (
                  children.length !== savedChildren.size ||
                  children.some((name) => !savedChildren.has(name))
                )
                  throw new Error("The original directory no longer matches its saved files");
              }
              return children.map((child) => {
                if (child.includes("\uFFFD") || child.toLowerCase() === ".git")
                  throw new Error("Uninspectable directory");
                return NodePath.join(name, child);
              });
            }
            if (!original.isFile() && !original.isSymbolicLink())
              throw new Error("Special file requires its owner");
            if (capture) {
              const inode = `${original.dev}/${original.ino}`;
              if (!capture.inodes.has(inode)) {
                capture.inodes.add(inode);
                capture.allocatedBytes += Number(original.blocks * 512n);
              }
            }
            if (capture && platform === "darwin" && original.isSymbolicLink()) {
              const siblings = symlinks.get(targetParent) ?? [];
              siblings.push(source);
              symlinks.set(targetParent, siblings);
            } else {
              if (capture) await NodeFSP.link(source, target);
              await verifySavedLink(source, target);
            }
            return [];
          }),
        ).then(async (children) => {
          await verifySavedDirectories(platform, cwd, saved, directories, signal);
          if (platform !== "win32") {
            await allCompleted(
              directories.map(async ({ source, target, stat }) => {
                const mode = Number(stat.mode & 0o7777n);
                if (capture && (mode & 0o7700) === 0o700) await NodeFSP.chmod(target, mode);
                const [current, saved] = await Promise.all([
                  NodeFSP.lstat(source, { bigint: true }),
                  NodeFSP.lstat(target, { bigint: true }),
                ]);
                if (
                  !sameSetupFile(current, stat) ||
                  !saved.isDirectory() ||
                  current.mode !== saved.mode ||
                  current.uid !== saved.uid ||
                  current.gid !== saved.gid
                )
                  throw new Error(
                    "Ignored directory metadata has changed or lacks a preserved copy",
                  );
              }),
            );
          }
          // Darwin's link(2) follows the source symlink. ln -P links the inode and accepts siblings in one call.
          for (const [parent, sources] of symlinks) {
            await runFile("/bin/ln", ["-P", ...sources, parent], { signal, timeout: 30_000 });
            await allCompleted(
              sources.map((source) =>
                verifySavedLink(source, NodePath.join(parent, NodePath.basename(source))),
              ),
            );
          }
          return children;
        });
        if (capture)
          capture.pending = work.then(
            () => undefined,
            () => undefined,
          );
        return work;
      },
      catch: releaseIoError("save ignored files", saved),
    }).pipe(Effect.timeout("30 seconds"));
    for (const children of results) {
      for (const child of children) pending.push(child);
    }
    count += batch.length;
    if (count + pending.length > 2_000_000) return false;
  }
  return true;
}, Effect.timeout("10 minutes"));

// Observe one SQLite snapshot, including archived threads. Resolve repeated bindings only once.
const decodeReleaseMemberLineage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadLineage),
);

const DURABLE_REF_PATTERN = /^refs\/(?:heads|remotes|archive)\//;
const ADMIN_METADATA_MAX_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_TIPS = 256;

interface ObservedThreadPayload {
  readonly branch?: unknown;
  readonly worktreePath?: unknown;
  readonly status?: unknown;
  readonly activeRunId?: unknown;
  readonly latestRunId?: unknown;
  readonly settledOverride?: unknown;
  readonly settledReason?: unknown;
  readonly unsettledAt?: unknown;
  readonly latestRunRequestedAt?: unknown;
  readonly delegatedFrom?: unknown;
  readonly pinnedAt?: unknown;
}

const parseThreadPayload = (raw: unknown): ObservedThreadPayload => {
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as ObservedThreadPayload) : {};
  } catch {
    return {};
  }
};

const readBranchState = Effect.fn("WorktreeRelease.readBranchState")(function* (cwd: string) {
  const headResult = yield* readGitWithStatus(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], {
    allowedExitCodes: [1],
  });
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null;
  const directRef = yield* readGitWithStatus(
    cwd,
    ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"],
    {
      allowedExitCodes: [1],
    },
  );
  if (directRef.exitCode !== 0) {
    return {
      head: head && oid.test(head) ? head : null,
      branch: null as string | null,
      branchRef: null as string | null,
      detached: true,
      symbolicAlias: false,
    };
  }
  const direct = gitOutputLine(directRef.stdout);
  const resolvedRef = gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]));
  const symbolicAlias = direct !== resolvedRef;
  const branch =
    !symbolicAlias && direct.startsWith("refs/heads/") ? direct.slice("refs/heads/".length) : null;
  return {
    head: head && oid.test(head) ? head : null,
    branch,
    branchRef: direct,
    detached: false,
    symbolicAlias,
  };
});

// The columns the release rules read. A database without them predates the rules, so the CLI
// cannot tell which run the sweep binds a release to.
const RELEASE_SCHEMA: Readonly<Record<string, ReadonlyArray<string>>> = {
  orchestration_v2_projection_threads: ["thread_id", "project_id", "payload_json", "deleted_at"],
  orchestration_v2_projection_runs: [
    "run_id",
    "thread_id",
    "ordinal",
    "status",
    "requested_at",
    "completed_at",
    "payload_json",
  ],
  orchestration_v2_projection_messages: ["message_id", "thread_id", "role", "payload_json"],
  orchestration_v2_projection_turn_items: ["thread_id", "run_id", "type", "status"],
  orchestration_v2_projection_subagents: [
    "subagent_id",
    "thread_id",
    "child_thread_id",
    "run_id",
    "origin",
    "status",
    "completed_at",
    "updated_at",
  ],
  orchestration_v2_effect_outbox: ["thread_id", "command_id", "effect_type", "status"],
  command_runs: ["thread_id"],
  projection_projects: ["project_id", "workspace_root", "deleted_at"],
};

const releaseSchemaState = (db: NodeSqlite.DatabaseSync) => {
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        readonly name: string;
      }>
    ).map((entry) => entry.name),
  );
  if (
    !tables.has("orchestration_v2_projection_threads") ||
    !tables.has("orchestration_v2_projection_runs")
  )
    return "missing" as const;
  for (const [table, columns] of Object.entries(RELEASE_SCHEMA)) {
    if (!tables.has(table)) return "incomplete" as const;
    const present = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ readonly name: string }>).map(
        (column) => column.name,
      ),
    );
    if (columns.some((column) => !present.has(column))) return "incomplete" as const;
  }
  const statusIndex = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'orchestration_v2_projection_runs_thread_status_idx'",
    )
    .get();
  return statusIndex === undefined ? ("incomplete" as const) : ("complete" as const);
};

const epochMillis = (value: unknown) => {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const looseLineage = (raw: unknown) => {
  let parsed: unknown = null;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  const lineage = typeof parsed === "object" && parsed !== null ? parsed : {};
  const { relationshipToParent, parentThreadId } = lineage as {
    readonly relationshipToParent?: unknown;
    readonly parentThreadId?: unknown;
  };
  return {
    relationshipToParent: typeof relationshipToParent === "string" ? relationshipToParent : null,
    parentThreadId: typeof parentThreadId === "string" ? parentThreadId : null,
  };
};

const runCompletionUnrecorded = (subject: string): WorktreeReleaseHoldItem => ({
  code: "run_completion_unrecorded",
  severity: "refuse",
  reason: `${subject} is completed but has no recorded completion time, so cleanup cannot order it.`,
  fix: "Verify the run's state in the server database before queuing a worktree release.",
});

const unlandedMember = (member: {
  readonly payloadJson: unknown;
  readonly runRequestedAt: string | null;
}): UnlandedWorkMember => {
  const payload = parseThreadPayload(member.payloadJson);
  return {
    settledOverride: payload.settledOverride,
    settledReason: payload.settledReason,
    unsettledAt: epochMillis(payload.unsettledAt),
    latestRunRequestedAt: epochMillis(member.runRequestedAt),
  };
};

const decodeDeletedThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);

const observeReleaseOwners = Effect.fn("WorktreeRelease.observeFamily")(function* (
  database: string,
  cwd: string,
  threadId: string,
  runId: string,
  branch: string | null,
) {
  const holds: Array<WorktreeReleaseHoldItem> = [];
  const waits: Array<WorktreeReleaseHoldItem> = [];
  const fs = yield* FileSystem.FileSystem;
  const unobserved = () => ({
    family: undefined,
    projectRoot: null as string | null,
    registeredBranch: null as string | null,
    holds,
    waits,
  });
  if (!(yield* fs.exists(database))) {
    holds.push({
      code: "server_database_missing",
      severity: "refuse",
      reason: "No T3.CodeShip server database was found for this --base-dir.",
      fix: "Pass the --base-dir (or T3CODE_HOME) of the server that owns this checkout.",
    });
    return unobserved();
  }
  const observed = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
        db.exec("PRAGMA busy_timeout = 5000;");
        return db;
      },
      catch: releaseIoError("open database", database),
    }),
    (db) =>
      Effect.gen(function* () {
        const read = <A>(operation: string, run: () => A) =>
          Effect.try({ try: run, catch: releaseIoError(operation, database) });
        const schema = yield* read("inspect database schema", () => {
          db.exec("BEGIN");
          return releaseSchemaState(db);
        });
        if (schema !== "complete") return schema;
        // Preparing can fail too (INDEXED BY on a changed index), so it stays inside read().
        const presentedRun = yield* read("prepare presented run query", () =>
          db.prepare(PRESENTED_RUN_SQL),
        );
        const otherActiveRun = yield* read("prepare active run query", () =>
          db.prepare(OTHER_ACTIVE_RUN_SQL),
        );
        const readThreadRunSummary = (targetThreadId: string) =>
          read("read thread runs", () => {
            const presented = presentedRun.get(targetThreadId) as
              | Partial<Record<keyof PresentedRunRow, unknown>>
              | undefined;
            const resolvedRunId = typeof presented?.runId === "string" ? presented.runId : null;
            const otherActive = otherActiveRun.get(targetThreadId, resolvedRunId, resolvedRunId) as
              | { readonly runId?: unknown; readonly status?: unknown }
              | undefined;
            return {
              runId: resolvedRunId,
              runStatus: typeof presented?.status === "string" ? presented.status : null,
              runRequestedAt:
                typeof presented?.requestedAt === "string" ? presented.requestedAt : null,
              runCompletedAt:
                typeof presented?.completedAt === "string" ? presented.completedAt : null,
              otherActiveRunId: typeof otherActive?.runId === "string" ? otherActive.runId : null,
              otherActiveRunStatus:
                typeof otherActive?.status === "string" ? otherActive.status : null,
            };
          });
        const requestedThreadRow = yield* read(
          "read requested thread",
          () =>
            (db
              .prepare(`
                SELECT t.thread_id AS threadId, t.project_id AS projectId, t.deleted_at AS deletedAt,
                  t.payload_json AS payloadJson,
                  json_extract(t.payload_json, '$.lineage') AS lineage
                FROM orchestration_v2_projection_threads t
                WHERE t.thread_id = ?
              `)
              .get(threadId) as
              | {
                  readonly threadId?: unknown;
                  readonly projectId?: unknown;
                  readonly deletedAt?: unknown;
                  readonly payloadJson?: unknown;
                  readonly lineage?: unknown;
                }
              | undefined) ?? null,
        );
        const requestedThread =
          requestedThreadRow === null
            ? null
            : {
                threadId: requestedThreadRow.threadId,
                projectId: requestedThreadRow.projectId,
                deletedAt: requestedThreadRow.deletedAt,
                payloadJson: requestedThreadRow.payloadJson,
                lineage: requestedThreadRow.lineage,
                ...(yield* readThreadRunSummary(threadId)),
              };
        const paths = yield* read("read worktree paths", () =>
          db
            .prepare(`
              SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS storedPath
              FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND storedPath IS NOT NULL
            `)
            .all(),
        );
        const matches = yield* Effect.forEach(
          paths,
          ({ storedPath }) =>
            Effect.gen(function* () {
              if (typeof storedPath !== "string" || !NodePath.isAbsolute(storedPath)) {
                return {
                  storedPath: null,
                  aliasIssue: "Cannot verify a saved checkout path.",
                  overlaps: false,
                };
              }
              if (storedPath === cwd) return { storedPath, aliasIssue: null, overlaps: false };
              const canonical = yield* observedCheckoutPath(NodePath.resolve(storedPath));
              if (canonical !== cwd)
                return {
                  storedPath: null,
                  aliasIssue: null,
                  overlaps: yield* overlapsResolvedPath(cwd, canonical),
                };
              if ((yield* releaseReceiptPath(storedPath)) !== cwd) {
                return {
                  storedPath: null,
                  aliasIssue: "A thread points to an alias of the checkout directory itself.",
                  overlaps: false,
                };
              }
              return { storedPath, aliasIssue: null, overlaps: false };
            }),
          { concurrency: 16 },
        );
        const aliasIssue = matches.find((entry) => entry.aliasIssue !== null)?.aliasIssue ?? null;
        const matchingPaths = yield* encodeCheckoutPaths(
          matches
            .map((entry) => entry.storedPath)
            .filter((spelling): spelling is string => spelling !== null),
        );
        const rawRows = yield* read(
          "read family threads",
          () =>
            db
              .prepare(`
                SELECT t.thread_id AS threadId, t.project_id AS projectId,
                  t.payload_json AS payloadJson,
                  json_extract(t.payload_json, '$.lineage') AS lineage,
                  json_extract(t.payload_json, '$.branch') AS branch
                FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL
                  AND json_extract(t.payload_json, '$.worktreePath') IN (SELECT value FROM json_each(?))
                ORDER BY t.thread_id
              `)
              .all(matchingPaths) as Array<{
              readonly threadId?: unknown;
              readonly projectId?: unknown;
              readonly payloadJson?: unknown;
              readonly lineage?: unknown;
              readonly branch?: unknown;
            }>,
        );
        const requestedSummary =
          requestedThread === null
            ? null
            : {
                runId: requestedThread.runId,
                runStatus: requestedThread.runStatus,
                runRequestedAt: requestedThread.runRequestedAt,
                runCompletedAt: requestedThread.runCompletedAt,
                otherActiveRunId: requestedThread.otherActiveRunId,
                otherActiveRunStatus: requestedThread.otherActiveRunStatus,
              };
        const rows = yield* Effect.forEach(rawRows, (row) =>
          typeof row.threadId === "string"
            ? (row.threadId === threadId && requestedSummary !== null
                ? Effect.succeed(requestedSummary)
                : readThreadRunSummary(row.threadId)
              ).pipe(Effect.map((summary) => ({ ...row, ...summary })))
            : Effect.succeed({
                ...row,
                runId: null as string | null,
                runStatus: null as string | null,
                runRequestedAt: null as string | null,
                runCompletedAt: null as string | null,
                otherActiveRunId: null as string | null,
                otherActiveRunStatus: null as string | null,
              }),
        );
        const runlessIds = rows
          .filter((row) => row.runId === null && typeof row.threadId === "string")
          .map((row) => String(row.threadId));
        const nativeSubagents = new Map<string, ReadonlyArray<Record<string, unknown>>>();
        if (runlessIds.length > 0 && rows.length > 1) {
          const query = yield* read("prepare family subagents query", () =>
            db.prepare(`
              SELECT thread_id AS threadId, run_id AS runId, origin, status, completed_at AS completedAt
              FROM orchestration_v2_projection_subagents
              WHERE child_thread_id = ?
              ORDER BY updated_at DESC, subagent_id DESC
            `),
          );
          for (const childId of runlessIds) {
            nativeSubagents.set(
              childId,
              yield* read("read family subagents", () => query.all(childId)),
            );
          }
        }
        const projectId =
          (typeof requestedThread?.projectId === "string" ? requestedThread.projectId : null) ??
          (typeof rows[0]?.projectId === "string" ? rows[0].projectId : null);
        const project =
          projectId === null
            ? { status: "missing" as const }
            : yield* read("read project workspace root", () => {
                const row = db
                  .prepare(
                    "SELECT workspace_root AS workspaceRoot, deleted_at AS deletedAt FROM projection_projects WHERE project_id = ?",
                  )
                  .get(projectId) as
                  | { readonly workspaceRoot?: unknown; readonly deletedAt?: unknown }
                  | undefined;
                if (row === undefined) return { status: "missing" as const };
                if (row.deletedAt !== null && row.deletedAt !== undefined) {
                  return { status: "deleted" as const };
                }
                if (typeof row.workspaceRoot === "string" && row.workspaceRoot.length > 0) {
                  return { status: "live" as const, workspaceRoot: row.workspaceRoot };
                }
                return { status: "missing" as const };
              });
        // The members the sweep holds for unlanded work, and the parents they were delegated by.
        const group = (rows.length > 0 ? rows : requestedThread === null ? [] : [requestedThread])
          .filter((row) => typeof row.threadId === "string")
          .map((row) => ({
            id: String(row.threadId),
            lineage: looseLineage(row.lineage),
            payloadJson: row.payloadJson,
            runRequestedAt: row.runRequestedAt as string | null,
          }));
        const parentQuery = yield* read("prepare parent thread query", () =>
          db.prepare(`
            SELECT thread_id AS threadId, payload_json AS payloadJson,
              json_extract(payload_json, '$.lineage') AS lineage
            FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL
          `),
        );
        const ancestors = yield* subagentAncestors(group, (parentId) =>
          read("read parent thread", () => {
            const parent = parentQuery.get(parentId) as
              | { readonly payloadJson?: unknown; readonly lineage?: unknown }
              | undefined;
            return parent === undefined
              ? null
              : {
                  id: parentId,
                  lineage: looseLineage(parent.lineage),
                  payloadJson: parent.payloadJson,
                  runRequestedAt: null as string | null,
                };
          }),
        );
        const leafSuffix = NodePath.sep + NodePath.basename(cwd);
        const tombstones = yield* read(
          "read deleted owners",
          () =>
            db.prepare(DELETED_OWNER_TOMBSTONES_SQL).all(leafSuffix, leafSuffix) as Array<
              Partial<DeletedOwnerTombstone>
            >,
        );
        return {
          requestedThread,
          rows,
          nativeSubagents,
          project,
          aliasIssue,
          overlaps: matches.some((entry) => entry.overlaps),
          group,
          ancestors,
          tombstones,
        };
      }),
    (db) => Effect.sync(() => db.close()),
  );

  if (observed === "missing") {
    holds.push({
      code: "server_database_uninitialized",
      severity: "refuse",
      reason: "Server database does not contain thread projections.",
      fix: "Pass the --base-dir (or T3CODE_HOME) of the server that owns this checkout.",
    });
    return unobserved();
  }
  if (observed === "incomplete") {
    holds.push({
      code: "server_database_incomplete",
      severity: "refuse",
      reason:
        "Server database lacks projections needed to tell which run the storage sweep binds a release to.",
      fix: "Upgrade the server that owns this checkout, or pass the --base-dir (or T3CODE_HOME) of a server with current projections.",
    });
    return unobserved();
  }

  if (observed.aliasIssue !== null) {
    holds.push({
      code: "checkout_path_alias",
      severity: "refuse",
      reason: observed.aliasIssue,
      fix: "Ensure threads reference the real checkout directory path rather than an alias.",
    });
  }
  if (observed.overlaps) {
    holds.push({
      code: "checkout_overlaps_thread",
      severity: "refuse",
      reason:
        "Another thread's checkout is inside this checkout or contains it, so cleanup will keep it.",
      fix: "Detach the other thread from its overlapping checkout, then queue again.",
    });
  }

  const { requestedThread, rows, nativeSubagents, project } = observed;
  const projectRoot = project.status === "live" ? project.workspaceRoot : null;
  const requestedPayload = parseThreadPayload(requestedThread?.payloadJson);
  const requestedThreadLive = requestedThread !== null && requestedThread.deletedAt === null;
  const registeredBranch =
    requestedThreadLive && typeof requestedPayload.branch === "string"
      ? requestedPayload.branch
      : null;

  // A deleted owner keeps the checkout, except a closed side chat of this owner that never ran.
  const closedSideChats: Array<OrchestrationV2AppThread> = [];
  for (const tombstone of observed.tombstones) {
    if (typeof tombstone.deletedWorktree !== "string") continue;
    if (!(yield* sameReleaseCheckout(tombstone.deletedWorktree, cwd))) {
      if (yield* usesReleasePath(cwd, tombstone.deletedWorktree)) {
        holds.push({
          code: "deleted_owner_overlaps",
          severity: "refuse",
          reason: "A deleted thread has a checkout overlapping this one, so cleanup will keep it.",
          fix: "Inspect the overlapping checkout and remove it manually before queuing a release.",
        });
        break;
      }
      continue;
    }
    const side =
      typeof tombstone.unused === "string"
        ? yield* decodeDeletedThread(tombstone.unused).pipe(Effect.orElseSucceed(() => null))
        : null;
    if (
      side === null ||
      typeof requestedThread?.projectId !== "string" ||
      !isClosedSideChatOf(side, {
        id: threadId,
        projectId: requestedThread.projectId,
        branch: registeredBranch,
      })
    ) {
      holds.push({
        code: "deleted_owner",
        severity: "refuse",
        reason: "A deleted thread with recorded activity still owns this checkout.",
        fix: "A deleted thread's checkout is removed by deletion cleanup; inspect it manually instead of queuing a release.",
      });
      break;
    }
    closedSideChats.push(side);
  }
  if (closedSideChats.length > 0) {
    const liveMembers = yield* Effect.forEach(rows, (row) =>
      decodeReleaseMemberLineage(row.lineage).pipe(
        Effect.map((lineage) => ({ id: ThreadId.make(String(row.threadId)), lineage })),
        Effect.orElseSucceed(() => null),
      ),
    );
    const members = liveMembers.filter((member) => member !== null);
    if (
      members.length !== rows.length ||
      worktreeOwner([...members, ...closedSideChats])?.id !== threadId
    ) {
      holds.push({
        code: "deleted_side_chat_unrelated",
        severity: "refuse",
        reason: "A deleted side chat bound to this checkout does not belong to its family.",
        fix: "Inspect the checkout manually before queuing a release.",
      });
    }
  }

  if (requestedThreadLive) {
    if (project.status === "deleted") {
      holds.push({
        code: "project_unavailable",
        severity: "refuse",
        reason: "The thread's owning project is deleted in the server database.",
        fix: "Restore the project or inspect the checkout manually before removing it.",
      });
    } else if (project.status === "missing") {
      holds.push({
        code: "project_unavailable",
        severity: "refuse",
        reason: "The thread's owning project was not found in the server database.",
        fix: "Verify the project exists in this server's database before queuing a worktree release.",
      });
    }
  }

  if (requestedThread === null) {
    holds.push({
      code: "thread_not_found",
      severity: "refuse",
      reason: `Thread ${threadId} was not found in this server's database.`,
      fix: "Verify the thread ID and --base-dir match the server that owns this checkout.",
    });
  } else if (requestedThread.deletedAt !== null) {
    holds.push({
      code: "thread_deleted",
      severity: "refuse",
      reason: `Thread ${threadId} is deleted.`,
      fix: "A deleted thread cannot queue a worktree release; let deletion cleanup remove the checkout or inspect it manually.",
    });
  } else if (!rows.some((row) => row.threadId === threadId)) {
    const registeredPath =
      typeof requestedPayload.worktreePath === "string" ? requestedPayload.worktreePath : null;
    holds.push({
      code: "worktree_path_mismatch",
      severity: "refuse",
      reason:
        registeredPath === null
          ? `Thread ${threadId} has no registered worktree path.`
          : `Checkout path differs from thread ${threadId}'s registered worktree path.`,
      fix:
        registeredPath === null
          ? "Pass a thread that owns this linked worktree."
          : "Pass the thread's registered worktree path to --worktree, or queue from the thread that owns this checkout.",
    });
  }

  if (rows.length === 1) {
    const sole = rows[0]!;
    if (sole.threadId !== threadId) {
      holds.push({
        code: "owner_mismatch",
        severity: "refuse",
        reason: `Checkout is owned by thread ${String(sole.threadId)}, not ${threadId}.`,
        fix: `Queue the release from the owning thread ${String(sole.threadId)}.`,
      });
    }
  }

  let family: Array<Effect.Success<ReturnType<typeof decodeReleaseMemberRow>>> | undefined;
  if (rows.length > 1) {
    const memberIds = new Set(rows.map((row) => row.threadId));
    let missingMemberRun = false;
    const resolvedRows: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      if (row.runId !== null) {
        resolvedRows.push(row);
        continue;
      }
      const lineage = yield* decodeReleaseMemberLineage(row.lineage).pipe(
        Effect.orElseSucceed(() => null),
      );
      const subagents =
        typeof row.threadId === "string" ? (nativeSubagents.get(row.threadId) ?? []) : [];
      const isFinishedNative = (entry: Record<string, unknown>) =>
        entry.origin === "provider_native" &&
        entry.threadId === lineage?.parentThreadId &&
        typeof entry.runId === "string" &&
        entry.runId.length > 0 &&
        ((typeof entry.status === "string" &&
          ["completed", "failed", "cancelled", "interrupted"].includes(entry.status)) ||
          (entry.status === "idle" &&
            typeof entry.completedAt === "string" &&
            entry.completedAt.length > 0));
      if (
        !lineage ||
        lineage.relationshipToParent !== "subagent" ||
        lineage.parentThreadId === null ||
        !memberIds.has(lineage.parentThreadId) ||
        subagents.length === 0 ||
        !subagents.every(isFinishedNative)
      ) {
        missingMemberRun = true;
        continue;
      }
      resolvedRows.push({
        ...row,
        runId: subagents[0]!.runId,
      });
    }
    if (missingMemberRun) {
      holds.push({
        code: "family_member_missing_run",
        severity: "refuse",
        reason: "A thread sharing this checkout has no run to release.",
        fix: "Wait for every sharing thread's run to finish or detach it from this checkout, then queue again.",
      });
    }
    if (resolvedRows.length === rows.length) {
      const decodedFamily = yield* Effect.forEach(resolvedRows, (row) =>
        decodeReleaseMemberRow(row),
      );
      const owner = worktreeOwner(
        decodedFamily.map((member) => ({ ...member, id: member.threadId })),
      );
      if (!owner || decodedFamily.some((member) => member.projectId !== owner.projectId)) {
        holds.push({
          code: "shared_checkout_unrelated",
          severity: "refuse",
          reason: "Checkout is shared by unrelated threads.",
          fix: "Detach the unrelated threads, then queue again from the remaining owner.",
        });
      } else {
        if (
          owner.id !== threadId ||
          owner.lineage.parentThreadId !== null ||
          owner.lineage.rootThreadId !== owner.id
        ) {
          holds.push({
            code: "owner_not_family_root",
            severity: "refuse",
            reason: `Only the root thread (${owner.id}) of the checkout family can release this shared checkout.`,
            fix: `Queue the release from the root thread ${owner.id} with its latest run.`,
          });
        }
        const ownerRow = rows.find((row) => row.threadId === owner.id);
        const ownerBranch = typeof ownerRow?.branch === "string" ? ownerRow.branch : null;
        if (ownerBranch !== null && rows.some((row) => row.branch !== ownerBranch)) {
          holds.push({
            code: "family_branch_mismatch",
            severity: "refuse",
            reason: "A thread sharing this checkout has a different registered branch.",
            fix: "Reconcile the shared threads' branches before queuing again.",
          });
        }
        family = decodedFamily;
      }
    }
    for (const row of rows) {
      if (row.threadId === threadId || row.runId === null) continue;
      const memberStatus = row.runStatus;
      if (memberStatus === "completed") {
        if (row.runCompletedAt === null) {
          holds.push(
            runCompletionUnrecorded(
              `Family thread ${String(row.threadId)}'s latest run (${String(row.runId)})`,
            ),
          );
        } else if (
          typeof row.otherActiveRunId === "string" &&
          typeof row.otherActiveRunStatus === "string"
        ) {
          waits.push({
            code: "run_still_active",
            severity: "wait",
            reason: `Family thread ${String(row.threadId)}'s run (${row.otherActiveRunId}) is still ${row.otherActiveRunStatus}; the sweep will wait for it to finish.`,
          });
        }
        continue;
      }
      if (memberStatus !== null && ENDED_INCOMPLETE_RUN_STATUSES.has(memberStatus)) {
        holds.push({
          code: "run_ended_incomplete",
          severity: "refuse",
          reason: `Family thread ${String(row.threadId)}'s latest run (${String(row.runId)}) ended with status ${memberStatus}, not completed.`,
          fix: "Complete a run on that thread or detach it before queuing a release.",
        });
      } else if (memberStatus !== null && ACTIVE_RUN_STATUSES.has(memberStatus)) {
        waits.push({
          code: "run_still_active",
          severity: "wait",
          reason: `Family thread ${String(row.threadId)}'s run (${String(row.runId)}) is still ${memberStatus}; the sweep will wait for it to finish.`,
        });
      } else {
        holds.push({
          code: "run_status_unknown",
          severity: "refuse",
          reason: `Family thread ${String(row.threadId)}'s latest run (${String(row.runId)}) has a missing or unrecognized authoritative status in the server database.`,
          fix: "Verify the family thread's latest run state in the server database before queuing a release.",
        });
      }
    }
  }

  if (requestedThreadLive) {
    if (registeredBranch === null) {
      holds.push({
        code: "thread_no_branch",
        severity: "refuse",
        reason: `Thread ${threadId} has no registered branch.`,
        fix: "Only a branch-backed worktree thread can queue a worktree release.",
      });
    } else if (branch === null) {
      holds.push({
        code: "branch_mismatch",
        severity: "refuse",
        reason: `Checkout has a detached HEAD, but thread ${threadId} is registered on branch ${registeredBranch}.`,
        fix: `switch the checkout to ${registeredBranch} at the same commit, then queue again`,
      });
    } else if (branch !== registeredBranch) {
      holds.push({
        code: "branch_mismatch",
        severity: "refuse",
        reason: `Checkout branch ${branch} differs from thread ${threadId}'s registered branch ${registeredBranch}.`,
        fix: `switch the checkout to ${registeredBranch} at the same commit, then queue again`,
      });
    }

    const latestRunId = requestedThread.runId;
    const latestRunStatus = requestedThread.runStatus;

    if (latestRunId === null) {
      holds.push({
        code: "run_missing",
        severity: "refuse",
        reason: `Thread ${threadId} has no recorded run to release.`,
        fix: "Complete a run on this thread before queuing a worktree release.",
      });
    } else if (latestRunId !== runId) {
      const latestEndedIncomplete =
        latestRunStatus !== null && ENDED_INCOMPLETE_RUN_STATUSES.has(latestRunStatus);
      holds.push({
        code: "run_mismatch",
        severity: "refuse",
        reason: `Requested run ${runId} differs from thread ${threadId}'s latest run ${latestRunId}.`,
        fix: latestEndedIncomplete
          ? `Latest run ${latestRunId} ended with status ${latestRunStatus}; let ordinary cleanup remove this checkout or finish a new run and queue with its run ID.`
          : `Queue again with --run ${latestRunId}.`,
      });
    } else if (latestRunStatus === "completed") {
      if (requestedThread.runCompletedAt === null) {
        holds.push(runCompletionUnrecorded(`Run ${runId}`));
      } else if (
        typeof requestedThread.otherActiveRunId === "string" &&
        typeof requestedThread.otherActiveRunStatus === "string"
      ) {
        waits.push({
          code: "run_still_active",
          severity: "wait",
          reason: `Run ${requestedThread.otherActiveRunId} is still ${requestedThread.otherActiveRunStatus}; the sweep will wait for it to finish.`,
        });
      }
    } else if (latestRunStatus !== null && ENDED_INCOMPLETE_RUN_STATUSES.has(latestRunStatus)) {
      holds.push({
        code: "run_ended_incomplete",
        severity: "refuse",
        reason: `Run ${runId} already ended with status ${latestRunStatus}, not completed.`,
        fix: "Only a completed (or currently active) run can release a worktree; let ordinary cleanup remove this checkout or finish a new run and queue with its run ID.",
      });
    } else if (latestRunStatus !== null && ACTIVE_RUN_STATUSES.has(latestRunStatus)) {
      waits.push({
        code: "run_still_active",
        severity: "wait",
        reason: `Run ${runId} is still ${latestRunStatus}; the sweep will wait for it to finish.`,
      });
    } else {
      holds.push({
        code: "run_status_unknown",
        severity: "refuse",
        reason: `Run ${runId} has a missing or unrecognized authoritative status in the server database.`,
        fix: "Verify the thread's latest run state in the server database before queuing a worktree release.",
      });
    }

    const payloads =
      rows.length > 0 ? rows.map((row) => parseThreadPayload(row.payloadJson)) : [requestedPayload];
    const unlanded = unlandedWorkHold(
      observed.group.map(unlandedMember),
      observed.ancestors.map(unlandedMember),
    );
    if (unlanded === "work is parked") {
      holds.push({
        code: "work_parked",
        severity: "refuse",
        reason:
          "Thread work, or the work of a thread that delegated it, is parked, so cleanup will keep this checkout.",
        fix: "Unpark the thread and the threads that delegated it before queuing a release.",
      });
    }
    if (unlanded === "reopened and not run since") {
      holds.push({
        code: "reopened_unrun",
        severity: "refuse",
        reason: "Thread was reopened and has not run since, so cleanup will keep this checkout.",
        fix: "Settle the thread or finish a new run before queuing a release.",
      });
    }
    if (payloads.some((payload) => payload.delegatedFrom != null)) {
      holds.push({
        code: "remote_delegate",
        severity: "refuse",
        reason: "Remote delegate ownership requires its peer.",
        fix: "Release this checkout through the peer that delegated it.",
      });
    }
    if (payloads.some((payload) => payload.pinnedAt != null)) {
      waits.push({
        code: "thread_pinned",
        severity: "wait",
        reason: "Thread is pinned; unpin it so the sweep can remove the checkout.",
      });
    }
    if (
      rows.length > 1 &&
      requestedPayload.settledOverride !== undefined &&
      requestedPayload.settledOverride !== "settled"
    ) {
      waits.push({
        code: "family_not_settled",
        severity: "wait",
        reason: "Shared checkout family root must settle before the sweep removes it.",
      });
    }
  }

  return { family, projectRoot, registeredBranch, holds, waits };
});

type SetupProof = NonNullable<Awaited<ReturnType<typeof readSetupProof>>>;

const readCheckoutSetupProof = (cwd: string, admin: string, projectRoot: string) =>
  Effect.tryPromise({
    try: async () => readSetupProof(admin, await NodeFSP.realpath(projectRoot), cwd),
    catch: releaseIoError("read setup proof", admin),
  }).pipe(Effect.timeout("5 seconds"));

const IGNORED_COPY_HOLD = "ignored files have changed or lack a preserved copy";
const SETUP_OUTPUT_HOLD = "standard setup output changed or could not be verified";

// Effect wraps a rejected check in an error that only says a promise failed, so follow the causes
// to the ones that say what failed, and to a failed command's own complaint.
// Bounds a runaway output line. It fits a full macOS path with its error, and a cut keeps both
// ends: the error code leads the line and the file it names closes it.
const FAILURE_LINE_LIMIT = 1024;
const FAILURE_LINE_HEAD = 256;

const boundedLine = (line: string) =>
  line.length <= FAILURE_LINE_LIMIT
    ? line
    : `${line.slice(0, FAILURE_LINE_HEAD)}…${line.slice(line.length - (FAILURE_LINE_LIMIT - FAILURE_LINE_HEAD - 1))}`;

export const failureText = (error: unknown) => {
  const parts: string[] = [];
  const add = (text: unknown) => {
    const first = (Buffer.isBuffer(text) ? text.toString() : typeof text === "string" ? text : "")
      .split("\n")
      .map((value) => value.trim())
      .find(Boolean);
    const line = first && boundedLine(first);
    if (line && !parts.includes(line)) parts.push(line);
  };
  for (let current = error, depth = 0; current instanceof Object && depth < 8; depth++) {
    if (
      current instanceof Error &&
      !Cause.isUnknownError(current) &&
      !(isWorktreeReleaseIoError(current) && current.cause instanceof Error)
    )
      add(current.message);
    if ("stderr" in current) add(current.stderr);
    current = "cause" in current ? current.cause : undefined;
  }
  return parts.slice(0, 4).join(": ") || "no error detail";
};

// A held checkout names what failed, so its owner can tell a slow disk from a changed file.
const failedCheckHold = (reason: string, check: string, error: unknown) =>
  Cause.isTimeoutError(error) ? `${check} timed out` : `${reason} (${failureText(error)})`;

const SAFE_SETUP_PROOF_MESSAGES = new Set([
  "Unrecognized setup proof",
  "Setup proof changed while reading",
  "Setup output crosses filesystems",
  "Setup file changed before reading",
  "Setup file was truncated while reading",
  "Setup file changed while reading",
  "Setup file grew while reading",
  "Setup file shrank while reading",
  "Setup file was replaced while reading",
  "Invalid setup output path",
  "Setup output has a redirected parent",
  "Setup directory changed while scanning",
  "Setup entry has no filesystem change stamp",
  "Uninspectable setup cache",
  "Uninspectable setup entry",
  "Setup output root is not a directory",
  "Dependency links outside the worktree",
  "Dependency links to the private setup checkout",
  "Setup link changed while scanning",
  "Setup output contains a special file",
  "Setup output exceeds content scan limit",
  "Setup output exceeds entry limit",
]);

const SAFE_SETUP_SCANNER_EXIT_PATTERN = /^Setup proof scanner exited without a result \(-?\d+\)$/;
const SAFE_ERRNO_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,32}$/;

// Map setup-proof and scanner failures to bounded categories so host paths and raw JSON fragments
// never reach CLI output or persisted SQLite hold reasons.
const safeSetupFailureHold = (reason: string, check: string, error: unknown): string => {
  for (let current: unknown = error, depth = 0; current instanceof Object && depth < 8; depth++) {
    if (Cause.isTimeoutError(current)) return `${check} timed out`;
    if (current instanceof SyntaxError) return `${reason} (malformed setup proof)`;
    if (current instanceof Error) {
      if (
        SAFE_SETUP_PROOF_MESSAGES.has(current.message) ||
        SAFE_SETUP_SCANNER_EXIT_PATTERN.test(current.message)
      ) {
        return `${reason} (${current.message})`;
      }
      if (
        "code" in current &&
        typeof current.code === "string" &&
        SAFE_ERRNO_CODE_PATTERN.test(current.code)
      ) {
        const label = current.code.startsWith("ERR_")
          ? `error ${current.code}`
          : `filesystem error ${current.code}`;
        return `${reason} (${label})`;
      }
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return `${reason} (unreadable or invalid setup data)`;
};

const isMissingEntryError = (error: unknown): boolean => {
  for (let current: unknown = error, depth = 0; current instanceof Object && depth < 8; depth++) {
    if ("code" in current && (current.code === "ENOENT" || current.code === "ENOTDIR")) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

const setupExtras = Effect.fn("WorktreeRelease.setupExtras")(function* (
  proof: SetupProof,
  cwd: string,
  status: string,
) {
  const records = status.split("\0").filter(Boolean);
  if (records.some((record) => !record.startsWith("!! "))) return null;
  const setup = records.filter((record) => hasSetupOnlyStatus(proof, record));
  const additions = yield* Effect.tryPromise({
    try: (signal) => inspectSetupProof(proof, cwd, setup.join("\0"), signal),
    catch: releaseIoError("inspect setup proof", cwd),
  }).pipe(Effect.timeout("10 minutes"));
  if (additions === null) return null;
  const owned = new Set(setup);
  // Git collapses these roots into the ignored node_modules entry.
  return [
    ...records.filter((record) => !owned.has(record)),
    ...additions.map((name) => `!! ${name}/`),
  ].join("\0");
});

const setupAdditionsInside = (proof: SetupProof, extras: string) =>
  extras.split("\0").flatMap((record) => {
    const name = record.slice(3).replace(/\/$/, "");
    return Object.keys(proof.modules).some((root) => name.startsWith(root + "/")) ? [name] : [];
  });

const captureSetupExtras = Effect.fn("WorktreeRelease.captureSetupExtras")(function* (cwd: string) {
  const admin = gitOutputLine(yield* readGit(cwd, ["rev-parse", "--absolute-git-dir"]));
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(NodePath.join(admin, setupProofName)))) return null;
  const registrations = yield* readGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const main = registrations.split("\0", 1)[0];
  if (!main?.startsWith("worktree ")) return null;
  const proof = yield* readCheckoutSetupProof(cwd, admin, main.slice("worktree ".length));
  return proof && !proof.inPlace
    ? yield* setupExtras(proof, cwd, yield* worktreeStatus(cwd))
    : null;
});

export interface ReleasePreflightContext {
  readonly baseDir: string;
  readonly worktreesDir: string;
  readonly settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  };
}

// The sweep removes a released checkout only from its worktree folders, in the layout a resume
// recreates; a checkout elsewhere would stay queued forever.
const releasePathHold = Effect.fnUntraced(function* (
  cwd: string,
  context: ReleasePreflightContext,
) {
  const path = yield* Path.Path;
  const roots = yield* resolveReleaseRoots(
    yield* sweptWorktreesDirectories(context.settings, context),
  );
  const isManagedWorktreePathIn = yield* makeIsManagedWorktreePathIn;
  const managed = managedWorktreesDirectories(
    context.settings,
    context.worktreesDir,
    path,
    yield* HostProcess.HomeDirectory,
  );
  return yield* worktreePathHold(cwd, {
    roots,
    requireManagedLayout: true,
    isManagedWorktreePath: (worktreePath) => isManagedWorktreePathIn(worktreePath, managed),
  });
});

export const queueWorktreeRelease = Effect.fn("WorktreeRelease.queue")(function* (input: {
  stateDir: string;
  dbPath?: string;
  threadId: string;
  runId: string;
  worktreePath: string;
  durableRef: string;
  alsoDurable?: readonly string[];
  saveIgnored?: boolean;
  /** Validate up front and refuse with holds; the CLI passes the server's worktree folders. */
  preflight?: ReleasePreflightContext;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const preflight = input.preflight !== undefined;

  if (preflight) {
    const resolvedInput = path.resolve(input.worktreePath);
    const inputStat = yield* Effect.result(lstatReleaseEntry(resolvedInput));
    if (Result.isFailure(inputStat)) {
      const missing = isMissingEntryError(inputStat.failure);
      return yield* new WorktreeReleaseRefusedError({
        holds: [
          {
            code: missing ? "worktree_missing" : "worktree_unreadable",
            severity: "refuse",
            reason: missing
              ? "Worktree path does not exist."
              : "Worktree path could not be inspected.",
            fix: missing
              ? "Pass the existing linked worktree path to --worktree."
              : "Verify permissions on the worktree path and its parent directories, then queue again.",
          },
        ],
      });
    }
    if (inputStat.success.isSymbolicLink()) {
      return yield* new WorktreeReleaseRefusedError({
        holds: [
          {
            code: "worktree_is_symlink",
            severity: "refuse",
            reason: "Worktree directory is a symbolic link.",
            fix: "Pass the real linked worktree directory path, not a symbolic link.",
          },
        ],
      });
    }
  }

  const cwdResult = yield* Effect.result(releasePath(input.worktreePath));
  if (Result.isFailure(cwdResult)) {
    if (!preflight) return yield* cwdResult.failure;
    return yield* new WorktreeReleaseRefusedError({
      holds: [
        {
          code: "worktree_unreadable",
          severity: "refuse",
          reason: "Worktree path could not be resolved.",
          fix: "Verify the worktree path exists and is accessible, then queue again.",
        },
      ],
    });
  }
  const cwd = cwdResult.success;
  const identityResult = yield* Effect.result(gitFileIdentity(path.join(cwd, ".git")));
  if (Result.isFailure(identityResult)) {
    if (!preflight) return yield* identityResult.failure;
    return yield* new WorktreeReleaseRefusedError({
      holds: [
        {
          code: "not_linked_worktree",
          severity: "refuse",
          reason: "Path is not a linked Git worktree.",
          fix: "Pass a disposable linked worktree path, not the primary checkout or a non-Git directory.",
        },
      ],
    });
  }
  const identity = identityResult.success;

  const holds: Array<WorktreeReleaseHoldItem> = [];
  const waits: Array<WorktreeReleaseHoldItem> = [];
  if (input.preflight) {
    const pathHold = yield* Effect.result(releasePathHold(cwd, input.preflight));
    if (Result.isFailure(pathHold) || pathHold.success !== null) {
      holds.push({
        code: "worktree_unmanaged",
        severity: "refuse",
        reason: Result.isFailure(pathHold)
          ? "Cleanup could not verify that this checkout is a managed worktree."
          : `Cleanup will keep this checkout: ${pathHold.success}.`,
        fix: "Release only a linked worktree that this server created in its worktrees folder.",
      });
    }
  }
  let branchState: Effect.Success<ReturnType<typeof readBranchState>>;
  if (preflight) {
    const branchResult = yield* Effect.result(readBranchState(cwd));
    if (Result.isFailure(branchResult)) {
      holds.push({
        code: "branch_uninspectable",
        severity: "refuse",
        reason: "Checkout HEAD and branch could not be inspected.",
        fix: "Inspect the checkout's Git HEAD and admin directory, then queue again.",
      });
      branchState = {
        head: null,
        branch: null,
        branchRef: null,
        detached: false,
        symbolicAlias: false,
      };
    } else {
      branchState = branchResult.success;
      if (branchState.symbolicAlias) {
        holds.push({
          code: "branch_symbolic_alias",
          severity: "refuse",
          reason: "Checkout HEAD points to a symbolic branch alias.",
          fix: "Switch the checkout directly to its registered branch at the same commit, then queue again.",
        });
      } else if (branchState.head === null) {
        holds.push({
          code: "unborn_head",
          severity: "refuse",
          reason: "Checkout HEAD does not resolve to a commit.",
          fix: "Ensure the checkout is on a committed branch before queuing a release.",
        });
      }
    }
  } else {
    branchState = yield* readBranchState(cwd);
    yield* readGit(cwd, ["check-ref-format", input.durableRef]);
    if (
      branchState.detached ||
      branchState.symbolicAlias ||
      branchState.branchRef === null ||
      !branchState.branchRef.startsWith("refs/heads/") ||
      branchState.branchRef === input.durableRef
    ) {
      return yield* new GitCommandError({
        operation: "WorktreeRelease.queue",
        command: "symbolic-ref",
        cwd,
        detail: "The durable ref must be separate from the worktree branch.",
      });
    }
  }

  const branch = branchState.branch;
  let observed: Effect.Success<ReturnType<typeof observeReleaseOwners>> | undefined;
  if (input.dbPath) {
    const observedResult = yield* Effect.result(
      observeReleaseOwners(input.dbPath, cwd, input.threadId, input.runId, branch),
    );
    if (Result.isFailure(observedResult)) {
      if (!preflight) return yield* observedResult.failure;
      holds.push({
        code: "server_database_unreadable",
        severity: "refuse",
        reason: "Server database could not be read for preflight validation.",
        fix: "Verify --base-dir (or T3CODE_HOME) points to an accessible T3.CodeShip server database, then queue again.",
      });
    } else {
      observed = observedResult.success;
    }
  }
  const family = observed?.family;
  if (observed) {
    holds.push(...observed.holds);
    waits.push(...observed.waits);
  }
  if (!preflight && holds.some((hold) => hold.severity === "refuse")) {
    return yield* new WorktreeReleaseRefusedError({ holds });
  }
  if (preflight && branchState.detached && !holds.some((hold) => hold.code === "branch_mismatch")) {
    holds.push({
      code: "detached_head",
      severity: "refuse",
      reason: "Checkout has a detached HEAD.",
      fix: "Switch the checkout to its registered branch at the same commit, then queue again.",
    });
  }

  let branchBase: Effect.Success<ReturnType<typeof readReleasedBranchBase>> = {
    name: null,
    ref: null,
  };
  if (branch !== null) {
    const baseResult = yield* Effect.result(readReleasedBranchBase(cwd, branch));
    if (Result.isFailure(baseResult)) {
      if (!preflight) return yield* baseResult.failure;
      holds.push({
        code: "invalid_branch_base",
        severity: "refuse",
        reason:
          baseResult.failure.operation === "WorktreeRelease.readBranchBase"
            ? baseResult.failure.detail
            : "Could not read branch base Git configuration.",
        fix: "Fix or unset the invalid branch base Git configuration before queuing again.",
      });
    } else {
      branchBase = baseResult.success;
      for (const [property, value, reference] of [
        ["t3-merge-base", branchBase.name, branchBase.name && "refs/heads/" + branchBase.name],
        [
          "gh-merge-base",
          branchBase.legacyName,
          branchBase.legacyName && "refs/heads/" + branchBase.legacyName,
        ],
        ["t3-merge-base-ref", branchBase.ref, branchBase.ref],
      ] as const) {
        if (!value || !reference) continue;
        const key = `branch.${branch}.${property}`;
        if (property !== "t3-merge-base-ref" && value.startsWith("-")) {
          if (!preflight)
            return yield* new GitCommandError({
              operation: "WorktreeRelease.queue",
              cwd,
              command: "git check-ref-format",
              detail: `${key} must not start with '-'.`,
            });
          holds.push({
            code: "invalid_branch_base",
            severity: "refuse",
            reason: `${key} must not start with '-'.`,
            fix: `Fix or unset git config ${key}, then queue again.`,
          });
          continue;
        }
        if (property === "t3-merge-base-ref" && !/^refs\/(?:heads|remotes)\//.test(value)) {
          if (!preflight)
            return yield* new GitCommandError({
              operation: "WorktreeRelease.queue",
              cwd,
              command: "git check-ref-format",
              detail: `${key} must name a local or remote ref.`,
            });
          holds.push({
            code: "invalid_branch_base",
            severity: "refuse",
            reason: `${key} must name a local or remote ref.`,
            fix: `Fix or unset git config ${key}, then queue again.`,
          });
          continue;
        }
        const checked = yield* Effect.result(readGit(cwd, ["check-ref-format", reference]));
        if (Result.isFailure(checked)) {
          if (!preflight)
            return yield* new GitCommandError({
              operation: "WorktreeRelease.queue",
              cwd,
              command: "git check-ref-format",
              detail: `${key} contains an invalid ref.`,
              cause: checked.failure,
            });
          holds.push({
            code: "invalid_branch_base",
            severity: "refuse",
            reason: `${key} contains an invalid ref.`,
            fix: `Fix or unset git config ${key}, then queue again.`,
          });
        }
      }
    }
  }

  let preflightSetupProof: SetupProof | null = null;
  let preflightHasSetupProof = false;
  let preflightStatus: string | null = null;
  if (preflight) {
    const preflightReport = yield* inspectWorktreeReleasePreflight({
      cwd,
      head: branchState.head,
      branch,
      registeredBranch: observed?.registeredBranch ?? null,
      family,
      durableRef: input.durableRef,
      ...(input.alsoDurable ? { alsoDurable: input.alsoDurable } : {}),
      saveIgnored: input.saveIgnored === true,
      dbProjectRoot: observed?.projectRoot ?? null,
    });
    holds.push(...preflightReport.holds);
    preflightSetupProof = preflightReport.setupProof;
    preflightHasSetupProof = preflightReport.hasSetupProofFile;
    preflightStatus = preflightReport.status;
    if (holds.some((hold) => hold.severity === "refuse")) {
      return yield* new WorktreeReleaseRefusedError({ holds });
    }
  }

  let head: string;
  if (branchState.head !== null) {
    head = branchState.head;
  } else {
    const headResult = yield* Effect.result(readGit(cwd, ["rev-parse", "--verify", "HEAD"]));
    if (Result.isFailure(headResult)) {
      if (!preflight) return yield* headResult.failure;
      return yield* new WorktreeReleaseRefusedError({
        holds: [
          {
            code: "branch_uninspectable",
            severity: "refuse",
            reason: "Checkout HEAD could not be resolved.",
            fix: "Ensure the checkout is on a committed branch before queuing a release.",
          },
        ],
      });
    }
    head = headResult.success.trim();
  }

  let directoryIdentity: string | undefined;
  if (yield* HostProcess.isWindows) {
    const dirIdResult = yield* Effect.result(checkoutDirectoryIdentity(cwd));
    if (Result.isFailure(dirIdResult)) {
      if (!preflight) return yield* dirIdResult.failure;
      return yield* new WorktreeReleaseRefusedError({
        holds: [
          {
            code: "worktree_unreadable",
            severity: "refuse",
            reason: "Worktree directory identity could not be read.",
            fix: "Verify permissions on the worktree directory, then queue again.",
          },
        ],
      });
    }
    directoryIdentity = dirIdResult.success;
  }

  const validatedRequest = yield* Effect.result(
    validateRequest({
      ...(family ? { family } : {}),
      threadId: input.threadId,
      runId: input.runId,
      worktreePath: cwd,
      branch: branch!,
      branchBase,
      durableRef: input.durableRef,
      ...(input.alsoDurable?.length ? { alsoDurable: input.alsoDurable } : {}),
      head,
      identity,
      ...(directoryIdentity !== undefined ? { directoryIdentity } : {}),
    }),
  );
  if (Result.isFailure(validatedRequest)) {
    if (!preflight) return yield* validatedRequest.failure;
    return yield* new WorktreeReleaseRefusedError({
      holds: [
        {
          code: "invalid_release_request",
          severity: "refuse",
          reason: "Worktree release request failed validation.",
          fix: "Verify the thread ID, run ID, branch base configuration, and checkout identity, then queue again.",
        },
      ],
    });
  }
  const request = validatedRequest.success;
  const directory = path.join(input.stateDir, WORKTREE_RELEASE_DIRECTORY);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });

  let extras: string | null = null;
  if (!input.saveIgnored) {
    if (preflight) {
      if (preflightSetupProof && !preflightSetupProof.inPlace) {
        const status = preflightStatus ?? (yield* worktreeStatus(cwd));
        const checked = yield* Effect.result(setupExtras(preflightSetupProof, cwd, status));
        if (Result.isFailure(checked)) {
          holds.push({
            code: "setup_output_unverified",
            severity: "held",
            reason: safeSetupFailureHold(
              SETUP_OUTPUT_HOLD,
              "verifying standard setup output",
              checked.failure,
            ),
            fix: "Pass --save-ignored to preserve ignored files, or restore/re-run worktree setup and queue again.",
          });
        } else if (checked.success === null) {
          holds.push({
            code: "setup_output_unverified",
            severity: "held",
            reason: SETUP_OUTPUT_HOLD,
            fix: "Pass --save-ignored to preserve ignored files, or restore/re-run worktree setup and queue again.",
          });
        } else {
          extras = checked.success;
          if (windowsSetupHost && extras) {
            const additions = setupAdditionsInside(preflightSetupProof, extras);
            if (additions.length) {
              const additionsHold = yield* windowsInspectionHold(
                cwd,
                { targets: additions },
                WINDOWS_WORKING_TREE_HOLD,
              );
              if (additionsHold) {
                return yield* new WorktreeReleaseRefusedError({
                  holds: [
                    {
                      code: "windows_working_tree_metadata",
                      severity: "refuse",
                      reason: additionsHold,
                      fix: "Remove alternate data streams, unexpected reparse points, or unverifiable entries inside setup caches on Windows, then queue again.",
                    },
                  ],
                });
              }
            }
          }
        }
      } else if (preflightHasSetupProof && preflightSetupProof === null) {
        // Stale or unreadable setup proof was already recorded as a cheap "held" issue above; skip scanning node_modules.
      }
    } else {
      extras = yield* captureSetupExtras(cwd).pipe(
        // Without the setup baseline nothing is preserved, so ignored output keeps the checkout.
        Effect.catch((cause) =>
          Effect.logError("Setup output could not be captured for a worktree release", {
            error: cause._tag,
          }).pipe(Effect.as(null)),
        ),
      );
    }
  }

  const capture: BackupCapture = {
    pending: Promise.resolve(),
    inodes: new Set(),
    allocatedBytes: 0,
  };
  let unpublished = true;
  const captureIgnored = Effect.gen(function* () {
    const saved =
      input.saveIgnored || extras
        ? yield* Effect.acquireRelease(
            existingWorkspacePath(directory).pipe(
              Effect.flatMap((parent) =>
                fs.makeTempDirectory({ directory: parent, prefix: "saved-" }),
              ),
            ),
            (saved) =>
              unpublished
                ? Effect.promise(() => capture.pending).pipe(
                    Effect.timeout("30 seconds"),
                    Effect.andThen(
                      Effect.tryPromise({
                        try: () => discardUnpublished(cwd, saved),
                        catch: releaseIoError("discard the unpublished backup", saved),
                      }),
                    ),
                    Effect.catch(() =>
                      Effect.logWarning(
                        "Retained an unpublished worktree backup; `t3 thread backups` lists it",
                      ),
                    ),
                  )
                : Effect.void,
          )
        : undefined;
    if (saved) {
      const records = extras ?? preflightStatus ?? (yield* worktreeStatus(cwd));
      if (!(yield* inspectIgnored(cwd, saved, records, capture)))
        return yield* new GitCommandError({
          operation: "WorktreeRelease.queue",
          command: "save ignored files",
          cwd,
          detail: `Could not preserve all ignored files in ${saved}.`,
        });
    }
    return saved;
  });
  // The CLI reports a refusal its caller can act on; the cause names local paths, so only its kind
  // is logged.
  const savedFiles = preflight
    ? yield* captureIgnored.pipe(
        Effect.catch((cause) =>
          Effect.logError("Could not save ignored files for a worktree release", {
            error: cause._tag,
          }).pipe(
            Effect.andThen(
              new WorktreeReleaseRefusedError({
                holds: [
                  {
                    code: "ignored_files_unsaved",
                    severity: "refuse",
                    reason: "Ignored files could not be saved before the release.",
                    fix: "Remove or commit what Git cannot copy among the ignored files (such as a nested repository), or queue without --save-ignored after backing them up yourself.",
                  },
                ],
              }),
            ),
          ),
        ),
      )
    : yield* captureIgnored;
  const savedRequest = {
    ...request,
    ...(savedFiles ? { savedFiles, savedAllocatedBytes: capture.allocatedBytes } : {}),
    ...(extras ? { savedSetupExtras: true as const } : {}),
    ...(extras === "" ? { requiresSetupProof: true as const } : {}),
  };
  const body = yield* encodeRequest(savedRequest);
  const heldIssues = holds.filter((hold) => hold.severity === "held");
  const initialHoldReason =
    heldIssues.length > 0
      ? heldIssues
          .map((hold) => hold.reason.charAt(0).toUpperCase() + hold.reason.slice(1))
          .join("; ")
      : null;
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  const dbPath = input.dbPath ?? path.join(input.stateDir, STATE_DB_FILENAME);
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (Option.isSome(store)) {
        yield* store.value.queueRelease({
          request: savedRequest,
          requestJson: body,
          holdReason: initialHoldReason,
        });
      } else {
        yield* queueReleaseInDatabase(dbPath, savedRequest, body, initialHoldReason);
      }
      unpublished = false;
    }),
  );
  return {
    file: worktreeReleaseName(cwd),
    savedFiles,
    savedAllocatedBytes: capture.allocatedBytes,
    holds: heldIssues,
    waits,
  };
}, Effect.scoped);

const readAutoMergeMarker = Effect.fn("WorktreeRelease.readAutoMergeMarker")(function* (
  file: string,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const before = await NodeFSP.lstat(file, { bigint: true });
      if (!before.isFile() || before.size > 65n || before.ino === 0n) return null;
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const buffer = Buffer.alloc(66);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (
          BigInt(bytesRead) !== before.size ||
          !sameSetupFile(await handle.stat({ bigint: true }), before)
        )
          return null;
        return buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    },
    catch: releaseIoError("read auto-merge marker", file),
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => null),
  );
});

const WINDOWS_WORKING_TREE_HOLD =
  "Windows worktree contains data or filesystem entries that could not be verified";

const windowsInspectionHold = (
  root: string,
  options: Parameters<typeof checkWindowsWorktreeFiles>[1],
  reason: string,
) =>
  Effect.tryPromise({
    try: (signal) => checkWindowsWorktreeFiles(root, { ...options, signal }),
    catch: releaseIoError("inspect Windows worktree files", root),
  }).pipe(
    Effect.timeout("10 minutes"),
    Effect.as(null),
    Effect.catch((error) =>
      Effect.succeed(
        error.cause instanceof WindowsWorktreeInspectionError
          ? `${reason} (${error.cause.check})`
          : safeSetupFailureHold(reason, "inspecting Windows worktree files", error),
      ),
    ),
  );

const windowsWorkingTreeHold = (input: {
  readonly cwd: string;
  readonly trackedLinks: ReadonlyArray<string>;
  readonly setupProof: SetupProof | null;
  readonly fullBackup: boolean;
  readonly hasStatus: boolean;
}) => {
  if (!windowsSetupHost || (input.hasStatus && !input.fullBackup && !input.setupProof)) {
    return Effect.succeed(null);
  }
  return windowsInspectionHold(
    input.cwd,
    {
      links: [...input.trackedLinks, ...(input.setupProof?.links.map((link) => link.name) ?? [])],
      modules: input.fullBackup ? [] : Object.keys(input.setupProof?.modules ?? {}),
    },
    WINDOWS_WORKING_TREE_HOLD,
  );
};

const worktreeRegistration = Effect.fn("WorktreeRelease.registration")(function* (
  cwd: string,
  projectRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const admin = yield* existingWorkspacePath(
    gitOutputLine(yield* readGit(cwd, ["rev-parse", "--absolute-git-dir"])),
  );
  const common = yield* existingWorkspacePath(
    gitOutputLine(
      yield* readGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ),
  );
  const backPointer = gitOutputLine(yield* fs.readFileString(path.join(admin, "gitdir")));
  if (
    path.dirname(admin) !== path.join(common, "worktrees") ||
    (yield* existingWorkspacePath(path.resolve(admin, backPointer))) !== path.join(cwd, ".git")
  )
    return null;
  // Waits out every index refresh already registered in this admin folder. createWorktree registers
  // one only after its own Git steps, so a checkout still being created here can start one later.
  // Its lock or copy then reads as another process's and callers refuse, as for leftovers of a crash;
  // a checkout recreated since the release was planned fails the plan's identity check.
  yield* (yield* GitVcsDriver.GitVcsDriver).awaitWorktreeIndexRefresh(admin);
  return { admin, common };
});

export const recoverInterruptedWorktree = Effect.fn("WorktreeRelease.recoverCheckout")(function* (
  cwd: string,
  projectRoot: string,
  branch: string,
  options: CheckoutRecoveryOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "WorktreeRelease.recoverCheckout",
      command: "restore",
      cwd,
      detail,
    });
  if (
    (yield* existingWorkspacePath(
      gitOutputLine(yield* readGit(cwd, ["rev-parse", "--show-toplevel"])),
    )) !== cwd
  )
    return yield* refuse("The restored working directory changed.");
  const identity = yield* gitFileIdentity(path.join(cwd, ".git"));
  if (options.replacementOf !== undefined) {
    // A timestamp or permission change updates ctime on the same Git pointer.
    const previous = pointerStamp.exec(options.replacementOf)?.[1];
    const current = pointerStamp.exec(identity)?.[1];
    if (previous === undefined || current === undefined || previous === current)
      return yield* refuse("Cannot verify a new Git checkout at the released path.");
  }
  if (
    options.original &&
    (!matchesFilesystemIdentity(identity, options.original.identity) ||
      (options.original.directoryIdentity !== undefined &&
        !matchesFilesystemIdentity(
          yield* checkoutDirectoryIdentity(cwd),
          options.original.directoryIdentity,
        )) ||
      (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim() !== options.original.head)
  )
    return yield* refuse("The original checkout or its HEAD changed during removal.");
  const registration = yield* worktreeRegistration(cwd, projectRoot);
  if (
    !registration ||
    gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"])) !== "refs/heads/" + branch
  )
    return yield* refuse("The restored checkout belongs to another repository or branch.");
  const { admin } = registration;
  if (options.original && (yield* HostProcess.isWindows)) yield* clearWindowsRemovalLock(admin);
  const head = (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
  // The release belongs to a different checkout. Its receipt cannot authorize changes
  // to the replacement's hook records, even when the current turn is writable.
  const adminFiles =
    options.replacementOf === undefined
      ? yield* settleFamilyCheckoutHook(cwd, admin, head)
      : yield* fs.readDirectory(admin);
  if (adminFiles.includes("locked") || adminFiles.some((entry) => entry.endsWith(".lock")))
    return yield* refuse("The restored checkout is locked.");
  const verifyVisibleTrackedFiles = readGit(cwd, ["ls-files", "-v", "-z"], {
    maxOutputBytes: 64 * 1024 * 1024,
  }).pipe(
    Effect.flatMap((tracked) =>
      tracked.split("\0").some((entry) => entry && !entry.startsWith("H "))
        ? Effect.fail(refuse("The restored checkout hides tracked files."))
        : Effect.void,
    ),
  );
  const trackedStatus = readGit(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=no",
    "--ignore-submodules=none",
    "--no-renames",
  ]);
  if (options.setup || options.replacementOf !== undefined) {
    if (adminFiles.includes(pendingFamilyCheckoutHook))
      return yield* refuse("The restored checkout has an unfinished post-checkout hook.");
    if (!adminFiles.includes("index"))
      return yield* refuse("The restored checkout has no working tree index.");
    if (options.setup) {
      yield* verifyVisibleTrackedFiles;
      // Setup can edit files. Missing tracked paths can also mean Git never finished the checkout.
      const changes = yield* trackedStatus;
      if (changes.split("\0").some((entry) => entry[0] === "D" || entry[1] === "D"))
        return yield* refuse("The restored checkout has missing tracked files.");
    }
    return;
  }
  const index = path.join(admin, "index");
  const hasIndex = yield* fs.exists(index);
  const pendingHook =
    !options.original && (!hasIndex || adminFiles.includes(pendingFamilyCheckoutHook));
  const verifyRepair = Effect.fnUntraced(function* () {
    if (!adminFiles.includes(pendingFamilyCheckoutHook)) return;
    yield* requireUnstartedFamilyHook(cwd, path.join(admin, pendingFamilyCheckoutHook), head);
  });
  const hook = Effect.fnUntraced(function* (stage: "prepare" | "finish") {
    if (!pendingHook) return;
    const git = yield* GitVcsDriver.GitVcsDriver;
    yield* familyCheckoutHook(
      cwd,
      admin,
      head,
      stage,
      (args) =>
        git
          .execute({ operation: "WorktreeRelease.recoverCheckout", cwd, timeoutMs: null, args })
          .pipe(Effect.map((result) => result.stdout)),
      options.followUpAt,
    );
  });
  if (!hasIndex) {
    if (options.original) return yield* refuse("The original checkout lost its index.");
    // A no-checkout registration has no index. A one-tree merge checks for obstructing user files.
    if ((yield* fs.readDirectory(cwd)).some((name) => name !== ".git"))
      return yield* refuse("Interrupted checkout contains local files.");
    yield* verifyRepair();
    yield* hook("prepare");
    yield* readGit(cwd, ["read-tree", "-m", "-u", "HEAD"]);
  }
  if (!(yield* fs.exists(index))) return yield* refuse("The restored checkout has no index.");
  yield* readGit(cwd, ["diff-index", "--cached", "--quiet", "HEAD", "--"]);
  yield* verifyVisibleTrackedFiles;
  const finish = Effect.fnUntraced(function* () {
    if (!pendingHook) return;
    const before = (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
    yield* hook("finish");
    const files = yield* fs.readDirectory(admin);
    if (
      files.includes("locked") ||
      files.some((entry) => entry.endsWith(".lock")) ||
      gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"])) !== "refs/heads/" + branch ||
      (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim() !== before ||
      (yield* trackedStatus)
    )
      return yield* refuse("The restored checkout changed during its post-checkout hook.");
  });
  const changes = yield* trackedStatus;
  if (!changes && options.original) {
    const original = options.original;
    const saved = original.savedFiles;
    if (
      (original.savedSetupExtras && saved === undefined) ||
      (saved !== undefined && !(yield* isWorktreeBackup(fs, original.backupDirectory, saved)))
    )
      return yield* refuse("The original checkout backup cannot be verified.");
    const verifySetup =
      original.savedSetupExtras ||
      original.requiresSetupProof ||
      (!saved && adminFiles.includes(setupProofName));
    if (saved || verifySetup) {
      // New untracked files can remain in the owner's checkout. Compare its ignored output with
      // the preserved files and, for a sealed install, verify the dependencies outside the backup.
      const ignored = (yield* worktreeStatus(cwd))
        .split("\0")
        .filter((entry) => entry.startsWith("!! "))
        .join("\0");
      let records = ignored;
      if (verifySetup) {
        const unverified = (error: unknown) =>
          refuse(
            `The original checkout's setup files could not be verified: ${failureText(error)}`,
          );
        const proof = yield* readCheckoutSetupProof(cwd, admin, projectRoot).pipe(
          Effect.mapError(unverified),
        );
        const extras =
          proof && (yield* setupExtras(proof, cwd, ignored).pipe(Effect.mapError(unverified)));
        if (extras === null)
          return yield* refuse("The original checkout lost or changed its setup files.");
        records = extras;
      }
      if (saved && !(yield* inspectIgnored(cwd, saved, records, "verify-original")))
        return yield* refuse("The original checkout no longer matches its saved files.");
    }
  }
  if (!changes) return yield* finish();
  if (!options.original && changes.endsWith("\0")) {
    const entries = changes.slice(0, -1).split("\0");
    if (
      entries.every((entry) => entry.startsWith(" D ") && !entry.includes("\uFFFD")) &&
      !(yield* readGit(cwd, ["ls-files", "--killed", "-z"]))
    ) {
      // A failed hook may itself have removed these files. Repair is only safe before its first run.
      yield* verifyRepair();
      // The index still matches HEAD. Write only its missing paths and never replace existing files.
      yield* readGit(cwd, ["checkout-index", "-z", "--stdin"], {
        stdin: entries.map((entry) => entry.slice(3) + "\0").join(""),
      });
      if (!(yield* trackedStatus)) return yield* finish();
    }
  }
  return yield* refuse("The restored checkout has incomplete or changed tracked files.");
});

const registeredReleaseCheckout = Effect.fn("WorktreeRelease.registeredCheckout")(function* (
  request: ReleaseRequest,
  projectRoot: string,
) {
  const path = yield* Path.Path;
  const cwd = request.worktreePath;
  if (
    (yield* existingWorkspacePath(
      gitOutputLine(yield* readGit(cwd, ["rev-parse", "--show-toplevel"])),
    )) !== cwd
  )
    return "working directory changed";
  if (
    !matchesFilesystemIdentity(yield* gitFileIdentity(path.join(cwd, ".git")), request.identity) ||
    (request.directoryIdentity !== undefined &&
      !matchesFilesystemIdentity(yield* checkoutDirectoryIdentity(cwd), request.directoryIdentity))
  )
    return "checkout was replaced";
  return (yield* worktreeRegistration(cwd, projectRoot)) ?? "checkout registration changed";
});

const releaseAnchors = Effect.fnUntraced(function* (
  request: ReleaseRequest,
  read: (args: string[]) => ReturnType<typeof readGit>,
) {
  const anchors: string[] = [];
  for (const ref of new Set([request.durableRef, ...(request.alsoDurable ?? [])])) {
    yield* read(["check-ref-format", ref]);
    const anchor = gitOutputLine(
      yield* read(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref]),
    ).split("\0");
    if (
      anchor.length !== 3 ||
      anchor[0] !== ref ||
      !oid.test(anchor[1]!) ||
      anchor[2] !== "" ||
      ref === "refs/heads/" + request.branch
    )
      return "durable ref is unavailable";
    anchors.push(anchor[1]!);
  }
  return anchors;
});

const releaseRepositoryHold = Effect.fnUntraced(function* (
  request: ReleaseRequest,
  cwd: string,
  common: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(path.join(common, "info", "grafts"))) return "repository uses grafts";
  const current = yield* readReleasedBranchBase(cwd, request.branch);
  const recorded = request.branchBase;
  // A receipt queued before bases were recorded vouches only for a branch without one.
  if (recorded === undefined) {
    if (current.name !== null || current.ref !== null || current.legacyName !== undefined)
      return "the release receipt predates base recording; queue the release again";
  } else if (
    current.name !== recorded.name ||
    current.ref !== recorded.ref ||
    current.legacyName !== recorded.legacyName
  )
    return "the recorded pull request base changed";
  return null;
});

const holdsOnlyFolders = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* lstatReleaseEntry(directory)).isDirectory()) return false;
  const entries = yield* fs.readDirectory(directory, { recursive: true });
  if (entries.length > 256) return false;
  for (const entry of entries)
    if (!(yield* lstatReleaseEntry(path.join(directory, entry))).isDirectory()) return false;
  return true;
});

type HistoryGitReader = (
  args: string[],
  options?: { readonly maxOutputBytes?: number; readonly stdin?: string },
) => ReturnType<typeof readGit>;

const inspectAdminDirectory = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly projectRoot: string;
  readonly admin: string;
  readonly currentHead: string | null;
  readonly initialLocalTips: ReadonlyArray<string>;
  readonly staged?: true;
  readonly collectAllHolds?: boolean;
  readonly readHistoryGit: HistoryGitReader;
}) {
  const {
    cwd,
    projectRoot,
    admin,
    currentHead,
    initialLocalTips,
    staged,
    collectAllHolds,
    readHistoryGit,
  } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const localTips = new Set<string>(initialLocalTips);
  const fetchTips = new Set<string>();
  const holds: Array<WorktreeReleaseHoldItem> = [];
  let setupProof: Awaited<ReturnType<typeof readSetupProof>> = null;
  let hasSetupProofFile = false;
  let tipLimitExceeded = false;

  if (windowsSetupHost && !staged) {
    const hold = yield* windowsInspectionHold(
      admin,
      { scanTimeoutMs: 15_000 },
      "worktree metadata requires its owner",
    );
    if (hold) {
      holds.push({
        code: "windows_admin_metadata",
        severity: "refuse",
        reason: hold,
        fix: "Inspect the worktree admin directory on Windows before queuing again.",
      });
    }
  }

  for (const name of (yield* fs.readDirectory(admin)).sort()) {
    if (
      ["HEAD", "index", "commondir", "gitdir"].includes(name) ||
      (staged && (name === "locked" || name === windowsRemovalPlanName))
    )
      continue;
    if (name === setupProofName) {
      hasSetupProofFile = true;
      const read = yield* Effect.result(readCheckoutSetupProof(cwd, admin, projectRoot));
      if (Result.isFailure(read)) {
        holds.push({
          code: "stale_setup_proof",
          severity: "held",
          reason: safeSetupFailureHold(
            "worktree setup metadata requires its owner",
            "reading worktree setup metadata",
            read.failure,
          ),
          fix: "Remove the stale setup proof or re-run worktree setup, then queue again.",
        });
      } else if (!read.success) {
        holds.push({
          code: "stale_setup_proof",
          severity: "held",
          reason: "worktree setup metadata requires its owner",
          fix: "Remove the stale setup proof or re-run worktree setup, then queue again.",
        });
      } else {
        setupProof = read.success;
      }
      continue;
    }
    const inspectEntry = Effect.gen(function* () {
      let file = path.join(admin, name);
      // Git keeps the emptied folders of a deleted worktree-only ref (refs/worktree, refs/bisect)
      // and of its reflog under logs/refs.
      if (name === "refs") {
        if (!(yield* holdsOnlyFolders(file))) {
          holds.push({
            code: "private_refs",
            severity: "refuse",
            reason: "worktree has private refs",
            fix: "Archive or remove the worktree-local refs under the admin refs/ directory, then queue again.",
          });
        }
        return;
      }
      if (name === "AUTO_MERGE") {
        const marker = yield* readAutoMergeMarker(file);
        if (marker === null) {
          holds.push({
            code: "uninspectable_auto_merge",
            severity: "refuse",
            reason: "worktree metadata requires its owner",
            fix: "Inspect or remove AUTO_MERGE in the worktree admin directory, then queue again.",
          });
          return;
        }
        const tree =
          currentHead === null
            ? ""
            : (yield* readHistoryGit(["rev-parse", "--verify", currentHead + "^{tree}"])).trim();
        if (!oid.test(tree) || marker !== tree + "\n") {
          holds.push({
            code: "unpreserved_auto_merge",
            severity: "refuse",
            reason: "worktree has an unpreserved auto-merge tree",
            fix: "Inspect or remove AUTO_MERGE in the worktree admin directory, then queue again.",
          });
        }
        return;
      }
      // Background git gc --auto writes diagnostic warnings to gc.log; it carries no owner data.
      if (name === "gc.log") {
        const stat = yield* lstatReleaseEntry(file);
        if (stat.size > ADMIN_METADATA_MAX_BYTES || !stat.isFile()) {
          holds.push({
            code: "metadata_exceeds_limit",
            severity: "refuse",
            reason: "worktree metadata exceeds inspection limit",
            fix: "Inspect or remove the oversized or non-regular gc.log file in the worktree admin directory, then queue again.",
          });
        }
        return;
      }
      if (name === "logs") {
        if (!(yield* lstatReleaseEntry(file)).isDirectory()) {
          holds.push({
            code: "private_reflogs",
            severity: "refuse",
            reason: "worktree has private reflogs",
            fix: "Inspect or remove the unexpected logs entry in the worktree admin directory, then queue again.",
          });
          return;
        }
        const logs = yield* fs.readDirectory(file);
        let privateReflogs = false;
        for (const log of logs) {
          if (
            log !== "HEAD" &&
            (log !== "refs" || !(yield* holdsOnlyFolders(path.join(file, log))))
          ) {
            privateReflogs = true;
            break;
          }
        }
        if (privateReflogs) {
          holds.push({
            code: "private_reflogs",
            severity: "refuse",
            reason: "worktree has private reflogs",
            fix: "Inspect or remove extra worktree reflogs under logs/ in the admin directory, then queue again.",
          });
          return;
        }
        if (!logs.includes("HEAD")) return;
        file = path.join(file, "HEAD");
      } else if (!["ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG"].includes(name)) {
        holds.push({
          code: "unknown_admin_metadata",
          severity: "refuse",
          reason: `worktree metadata ${name} requires its owner`,
          fix: `Inspect, preserve, or remove ${name} in the worktree admin directory (or finish/unlock any active Git operation), then queue again.`,
        });
        return;
      }
      const stat = yield* lstatReleaseEntry(file);
      if (stat.size > ADMIN_METADATA_MAX_BYTES || !stat.isFile()) {
        holds.push({
          code: "metadata_exceeds_limit",
          severity: "refuse",
          reason: "worktree metadata exceeds inspection limit",
          fix: `Inspect or remove the oversized or non-regular ${name} metadata entry, then queue again.`,
        });
        return;
      }
      const contents = yield* fs.readFileString(file);
      if (name === "COMMIT_EDITMSG") {
        // A power cut can leave the file zero-filled; with no text it holds no message to keep.
        if (contents.replaceAll("\0", "").trim() === "") return;
        const headMessage =
          currentHead === null
            ? null
            : (yield* readHistoryGit(["log", "-1", "--format=format:%B", "HEAD"])).replaceAll(
                "\r\n",
                "\n",
              );
        if (headMessage === null || contents.replaceAll("\r\n", "\n") !== headMessage) {
          holds.push({
            code: "unpreserved_commit_message",
            severity: "refuse",
            reason: "worktree contains an unpreserved commit message",
            fix: "Preserve or remove COMMIT_EDITMSG in the worktree admin directory, then queue again.",
          });
        }
        return;
      }
      const targetTips = name === "FETCH_HEAD" ? fetchTips : localTips;
      let malformedHistory = false;
      for (const line of contents.split(/\r?\n/).filter(Boolean)) {
        const hashes = name === "logs" ? line.split(" ", 2) : [line.split("\t")[0]!];
        if (name === "logs" && hashes.length !== 2) {
          malformedHistory = true;
          break;
        }
        for (const hash of hashes) {
          if (!oid.test(hash)) {
            malformedHistory = true;
            break;
          }
          if (!/^0+$/.test(hash)) targetTips.add(hash);
        }
        if (malformedHistory) break;
        const uniqueCount = new Set([...localTips, ...fetchTips]).size;
        if (uniqueCount > MAX_HISTORY_TIPS) {
          tipLimitExceeded = true;
          break;
        }
      }
      if (malformedHistory) {
        holds.push({
          code: "history_uninspectable",
          severity: "refuse",
          reason: "worktree history could not be inspected",
          fix: `Inspect ${name} in the worktree admin directory for malformed object IDs, then queue again.`,
        });
      }
    });
    if (collectAllHolds) {
      const entryResult = yield* Effect.result(inspectEntry);
      if (Result.isFailure(entryResult)) {
        holds.push({
          code: "admin_metadata_uninspectable",
          severity: "refuse",
          reason: `worktree metadata ${name} could not be inspected`,
          fix: `Inspect permissions and contents of ${name} in the worktree admin directory, then queue again.`,
        });
      }
    } else {
      yield* inspectEntry;
    }
  }
  if (tipLimitExceeded) {
    holds.push({
      code: "history_inspection_limit",
      severity: "refuse",
      reason: "worktree history exceeds inspection limit",
      fix: "Expire or prune excess worktree reflog/FETCH_HEAD entries after verifying history is preserved, then queue again.",
    });
  }
  return { setupProof, hasSetupProofFile, localTips, fetchTips, holds, tipLimitExceeded };
});

const inspectTipObjects = Effect.fnUntraced(function* (
  readHistoryGit: HistoryGitReader,
  localTips: ReadonlySet<string>,
  fetchOnlyTips: ReadonlyArray<string>,
) {
  const ordered = [...localTips, ...fetchOnlyTips];
  if (ordered.length === 0) {
    return {
      existingLocal: [] as Array<string>,
      existingFetchOnly: [] as Array<string>,
      missingLocalCount: 0,
      missingFetchCount: 0,
      uninspectableCount: 0,
    };
  }
  const output = yield* readHistoryGit(["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    stdin: ordered.join("\n") + "\n",
  });
  const lines = output.split(/\r?\n/).filter(Boolean);
  const existingLocal: Array<string> = [];
  const existingFetchOnly: Array<string> = [];
  let missingLocalCount = 0;
  let missingFetchCount = 0;
  let uninspectableCount = 0;
  for (const [index, tip] of ordered.entries()) {
    const isLocal = index < localTips.size;
    const line = lines[index] ?? "";
    if (line.endsWith(" missing")) {
      if (isLocal) missingLocalCount++;
      else missingFetchCount++;
      continue;
    }
    const type = line.split(" ")[1];
    if (type === "commit" || type === "tag") {
      if (isLocal) existingLocal.push(tip);
      else existingFetchOnly.push(tip);
    } else {
      uninspectableCount++;
    }
  }
  return {
    existingLocal,
    existingFetchOnly,
    missingLocalCount,
    missingFetchCount,
    uninspectableCount,
  };
});

const countUnpreservedTips = Effect.fnUntraced(function* (
  readHistoryGit: HistoryGitReader,
  tips: ReadonlyArray<string>,
  anchors: ReadonlyArray<string>,
) {
  const uniqueTips = [...new Set(tips)];
  if (uniqueTips.length === 0 || anchors.length === 0) return 0;
  const first = (yield* readHistoryGit([
    "rev-list",
    "--max-count=1",
    ...uniqueTips,
    "--not",
    ...anchors,
  ])).trim();
  if (!first) return 0;
  if (uniqueTips.length === 1) return 1;
  // --no-walk still walks history when combined with --not; check each tip with --max-count=1 instead.
  const unreachable = yield* Effect.forEach(
    uniqueTips,
    (tip) =>
      readHistoryGit(["rev-list", "--max-count=1", tip, "--not", ...anchors]).pipe(
        Effect.map((out) => out.trim() !== ""),
      ),
    { concurrency: 8 },
  );
  return unreachable.filter(Boolean).length;
});

const inspectTrackedIndex = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = yield* trackedIndex(cwd);
  const trackedLinks: Array<string> = [];
  const holds: Array<WorktreeReleaseHoldItem> = [];
  if (index && !index.endsWith("\0")) {
    holds.push({
      code: "incomplete_index",
      severity: "refuse",
      reason: "incomplete worktree index",
      fix: "Inspect the worktree index with git status and repair it before queuing again.",
    });
    return { index, trackedLinks, holds };
  }
  let hiddenChanges = false;
  let badGitlink = false;
  let dirtyGitlink = false;
  for (const item of index.split("\0").filter(Boolean)) {
    const entry = /^H (100644|100755|120000|160000) [a-f0-9]+ 0\t/.exec(item);
    if (!entry) {
      hiddenChanges = true;
      continue;
    }
    if (windowsSetupHost && entry[1] === "120000") trackedLinks.push(item.slice(entry[0].length));
    if (entry[1] !== "160000") continue;
    // Git status can omit arbitrary files inside an uninitialized gitlink.
    const name = item.slice(entry[0].length);
    if (
      name.includes("\uFFFD") ||
      path.isAbsolute(name) ||
      name.split(/[\\/]/).some((part) => !part || part === "." || part === "..")
    ) {
      badGitlink = true;
      continue;
    }
    const target = path.join(cwd, name);
    if (
      (yield* existingWorkspacePath(target)) !== target ||
      !(yield* lstatReleaseEntry(target)).isDirectory() ||
      (yield* fs.readDirectory(target)).length
    ) {
      dirtyGitlink = true;
    }
  }
  if (hiddenChanges) {
    holds.push({
      code: "hidden_index_changes",
      severity: "refuse",
      reason: "worktree index contains hidden changes",
      fix: "Clear assume-unchanged/skip-worktree flags or commit/discard staged changes, then queue again.",
    });
  }
  if (badGitlink) {
    holds.push({
      code: "gitlink_uninspectable",
      severity: "refuse",
      reason: "gitlink path could not be inspected",
      fix: "Inspect submodule entries in this worktree before queuing again.",
    });
  }
  if (dirtyGitlink) {
    holds.push({
      code: "gitlink_local_data",
      severity: "refuse",
      reason: "gitlink contains local data",
      fix: "Preserve or remove local files inside the uninitialized submodule directory, then queue again.",
    });
  }
  return { index, trackedLinks, holds };
});

const inspectWorktreeReleasePreflight = Effect.fn("WorktreeRelease.preflight")(function* (input: {
  readonly cwd: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly registeredBranch: string | null;
  readonly family: ReleaseRequest["family"];
  readonly durableRef: string;
  readonly alsoDurable?: readonly string[];
  readonly saveIgnored: boolean;
  readonly dbProjectRoot: string | null;
}) {
  const {
    cwd,
    head,
    branch,
    registeredBranch,
    family,
    durableRef,
    alsoDurable,
    saveIgnored,
    dbProjectRoot,
  } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const holds: Array<WorktreeReleaseHoldItem> = [];
  const readHistoryGit: HistoryGitReader = (args, options) => readGit(cwd, args, options);

  if (family) {
    const hookResult = yield* Effect.result(
      supportsFamilyCheckoutHook((args) => readGit(cwd, args)),
    );
    if (Result.isFailure(hookResult) || !hookResult.success) {
      holds.push({
        code: "family_hook_unavailable",
        severity: "refuse",
        reason: familyHookUnavailable,
        fix: "Upgrade Git to a version supporting family checkout hooks before releasing a shared checkout.",
      });
    }
  }

  let gitProjectRoot: string | null = null;
  const registrationsResult = yield* Effect.result(
    readGit(cwd, ["worktree", "list", "--porcelain", "-z"]),
  );
  if (Result.isSuccess(registrationsResult)) {
    const mainEntry = registrationsResult.success.split("\0", 1)[0];
    gitProjectRoot = mainEntry?.startsWith("worktree ")
      ? mainEntry.slice("worktree ".length)
      : null;
  }

  let projectRoot: string | null = gitProjectRoot;
  let dbProjectMissing = false;
  if (dbProjectRoot !== null) {
    const exists = yield* fs.exists(dbProjectRoot).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      projectRoot = dbProjectRoot;
    } else {
      dbProjectMissing = true;
      holds.push({
        code: "project_unavailable",
        severity: "refuse",
        reason: "The thread's project workspace root is unavailable on disk.",
        fix: "Restore or update the project's workspace root before queuing a worktree release.",
      });
    }
  }

  let registration: { readonly admin: string; readonly common: string } | null = null;
  const inspectionProjectRoot = !dbProjectMissing ? projectRoot : gitProjectRoot;
  if (inspectionProjectRoot === null) {
    holds.push({
      code: "registration_mismatch",
      severity: "refuse",
      reason: "checkout registration changed",
      fix: "Verify the worktree is registered with its Git repository via git worktree list --porcelain.",
    });
  } else {
    const topLevelResult = yield* Effect.result(
      readGit(cwd, ["rev-parse", "--show-toplevel"]).pipe(
        Effect.flatMap((output) => existingWorkspacePath(gitOutputLine(output))),
      ),
    );
    if (Result.isFailure(topLevelResult)) {
      holds.push({
        code: "working_directory_changed",
        severity: "refuse",
        reason: "working directory could not be inspected",
        fix: "Verify the worktree directory is a valid Git checkout, then queue again.",
      });
    } else if (topLevelResult.success !== cwd) {
      holds.push({
        code: "working_directory_changed",
        severity: "refuse",
        reason: "working directory changed",
        fix: "Pass the worktree root directory to --worktree.",
      });
    } else {
      const registrationResult = yield* Effect.result(
        worktreeRegistration(cwd, inspectionProjectRoot),
      );
      if (Result.isFailure(registrationResult)) {
        holds.push({
          code: "registration_mismatch",
          severity: "refuse",
          reason: "checkout registration could not be inspected",
          fix: "Verify the worktree admin gitdir backpointer and project registration via git worktree list --porcelain, then queue again.",
        });
      } else if (!registrationResult.success) {
        holds.push({
          code: "registration_mismatch",
          severity: "refuse",
          reason: "checkout registration changed",
          fix: "Verify the checkout belongs to the thread's project repository.",
        });
      } else {
        registration = registrationResult.success;
      }
    }
  }

  // Validate --durable-ref and every --also-durable-ref against Git and the checkout's own branch.
  // Refer to invalid arguments only by flag and position so accidental URLs or tokens never echo back.
  const effectiveBranch = branch ?? registeredBranch;
  const anchors: Array<string> = [];
  const rawRefInputs: Array<{ readonly label: string; readonly ref: string }> = [
    { label: "--durable-ref", ref: durableRef },
    ...(alsoDurable ?? []).map((ref, index) => ({
      label:
        (alsoDurable?.length ?? 0) === 1
          ? "--also-durable-ref"
          : `--also-durable-ref #${index + 1}`,
      ref,
    })),
  ];
  const seenRefs = new Set<string>();
  for (const { label, ref } of rawRefInputs) {
    if (seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    if (!DURABLE_REF_PATTERN.test(ref)) {
      holds.push({
        code: "invalid_durable_ref",
        severity: "refuse",
        reason: `${label} must start with refs/heads/, refs/remotes/, or refs/archive/.`,
        fix: "Pass a full durable ref such as refs/remotes/origin/main or refs/archive/<name>.",
      });
      continue;
    }
    const formatted = yield* Effect.result(readGit(cwd, ["check-ref-format", ref]));
    if (Result.isFailure(formatted)) {
      holds.push({
        code: "invalid_durable_ref",
        severity: "refuse",
        reason: `${label} is not a valid Git ref name.`,
        fix: "Pass a valid full ref such as refs/remotes/origin/main or refs/archive/<name>.",
      });
      continue;
    }
    if (effectiveBranch !== null && ref === "refs/heads/" + effectiveBranch) {
      holds.push({
        code: "durable_ref_is_worktree_branch",
        severity: "refuse",
        reason: `${label} names the worktree's own branch (${effectiveBranch}), which cannot serve as a durable anchor.`,
        fix: `Archive the tip at a separate ref such as refs/archive/${effectiveBranch} (or pass a remote-tracking ref like refs/remotes/origin/main), then queue again.`,
      });
      continue;
    }
    const anchorResult = yield* Effect.result(
      readGit(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref]),
    );
    if (Result.isFailure(anchorResult)) {
      holds.push({
        code: "durable_ref_unavailable",
        severity: "refuse",
        reason: `${label} could not be inspected.`,
        fix: "Verify the ref exists and points directly to a commit, then queue again.",
      });
      continue;
    }
    const anchor = gitOutputLine(anchorResult.success).split("\0");
    if (anchor.length !== 3 || anchor[0] !== ref || !oid.test(anchor[1]!) || anchor[2] !== "") {
      holds.push({
        code: "durable_ref_unavailable",
        severity: "refuse",
        reason: `${label} is unavailable (missing or symbolic ref).`,
        fix: "Verify the ref exists and points directly to a commit (for example, fetch origin or create an archive ref), then queue again.",
      });
      continue;
    }
    anchors.push(anchor[1]!);
  }

  let setupProof: SetupProof | null = null;
  let hasSetupProofFile = false;
  if (registration && inspectionProjectRoot !== null) {
    const graftsCheck = yield* Effect.result(
      fs.exists(path.join(registration.common, "info", "grafts")),
    );
    if (Result.isFailure(graftsCheck)) {
      holds.push({
        code: "admin_metadata_uninspectable",
        severity: "refuse",
        reason: "Repository common metadata could not be inspected.",
        fix: "Verify permissions on the repository's .git directory, then queue again.",
      });
    } else if (graftsCheck.success) {
      holds.push({
        code: "repository_grafts",
        severity: "refuse",
        reason: "repository uses grafts",
        fix: "Remove .git/info/grafts before queuing a worktree release.",
      });
    }
    const adminResult = yield* Effect.result(
      inspectAdminDirectory({
        cwd,
        projectRoot: inspectionProjectRoot,
        admin: registration.admin,
        currentHead: head,
        initialLocalTips: head ? [head] : [],
        collectAllHolds: true,
        readHistoryGit,
      }),
    );
    if (Result.isFailure(adminResult)) {
      holds.push({
        code: "admin_metadata_uninspectable",
        severity: "refuse",
        reason: "Worktree admin metadata could not be inspected.",
        fix: "Inspect permissions and files in the worktree admin directory, then queue again.",
      });
    } else {
      const adminInspection = adminResult.success;
      setupProof = adminInspection.setupProof;
      hasSetupProofFile = adminInspection.hasSetupProofFile;
      holds.push(...adminInspection.holds);

      if (!adminInspection.tipLimitExceeded) {
        const fetchOnlyTips = [...adminInspection.fetchTips].filter(
          (tip) => !adminInspection.localTips.has(tip),
        );
        const objectsResult = yield* Effect.result(
          inspectTipObjects(readHistoryGit, adminInspection.localTips, fetchOnlyTips),
        );
        if (Result.isFailure(objectsResult)) {
          holds.push({
            code: "history_uninspectable",
            severity: "refuse",
            reason: "Worktree history objects could not be inspected.",
            fix: "Inspect the repository object store and worktree history, then queue again.",
          });
        } else {
          const objects = objectsResult.success;
          if (objects.missingFetchCount > 0) {
            holds.push({
              code: "fetch_head_missing_objects",
              severity: "refuse",
              count: objects.missingFetchCount,
              reason: `FETCH_HEAD references ${objects.missingFetchCount} missing Git ${objects.missingFetchCount === 1 ? "object" : "objects"} not present in the local object store.`,
              fix: "Fetch or recover the missing object(s) if needed, or clear the stale FETCH_HEAD entry once verified, then queue again.",
            });
          }
          if (objects.missingLocalCount > 0) {
            holds.push({
              code: "worktree_history_missing_objects",
              severity: "refuse",
              count: objects.missingLocalCount,
              reason: `Worktree history references ${objects.missingLocalCount} missing Git ${objects.missingLocalCount === 1 ? "object" : "objects"}.`,
              fix: "Inspect the repository object store and recover the missing history before queuing again.",
            });
          }
          if (objects.uninspectableCount > 0) {
            holds.push({
              code: "history_uninspectable",
              severity: "refuse",
              count: objects.uninspectableCount,
              reason: `Worktree history references ${objects.uninspectableCount} non-commit ${objects.uninspectableCount === 1 ? "object" : "objects"}.`,
              fix: "Inspect worktree reflogs and FETCH_HEAD before queuing again.",
            });
          }
          if (anchors.length > 0) {
            const localCountResult = yield* Effect.result(
              countUnpreservedTips(readHistoryGit, objects.existingLocal, anchors),
            );
            if (Result.isFailure(localCountResult)) {
              holds.push({
                code: "history_uninspectable",
                severity: "refuse",
                reason:
                  "Worktree commit reachability could not be verified against the durable ref(s).",
                fix: "Inspect the repository object store and durable ref(s), then queue again.",
              });
            } else if (localCountResult.success > 0) {
              const count = localCountResult.success;
              holds.push({
                code: "commits_outside_durable_ref",
                severity: "refuse",
                count,
                reason: `Worktree has ${count} commit ${count === 1 ? "tip" : "tips"} outside the durable ref(s).`,
                fix: "Ensure local commits are reachable from --durable-ref or archive them and pass --also-durable-ref <full-ref>, then queue again.",
              });
            }
            const fetchCountResult = yield* Effect.result(
              countUnpreservedTips(readHistoryGit, objects.existingFetchOnly, anchors),
            );
            if (Result.isFailure(fetchCountResult)) {
              holds.push({
                code: "history_uninspectable",
                severity: "refuse",
                reason: "FETCH_HEAD reachability could not be verified against the durable ref(s).",
                fix: "Inspect FETCH_HEAD and the durable ref(s), then queue again.",
              });
            } else if (fetchCountResult.success > 0) {
              const count = fetchCountResult.success;
              holds.push({
                code: "fetch_head_outside_durable_ref",
                severity: "refuse",
                count,
                reason: `FETCH_HEAD has ${count} ${count === 1 ? "record" : "records"} outside the durable ref(s).`,
                fix: "Pass --also-durable-ref <full-ref> for a ref covering the fetched commit(s) (for example refs/remotes/origin/main or an archive ref), then queue again.",
              });
            }
          }
        }
      }
    }
  }

  let indexInspection: Effect.Success<ReturnType<typeof inspectTrackedIndex>> | null = null;
  const indexResult = yield* Effect.result(inspectTrackedIndex(cwd));
  if (Result.isFailure(indexResult)) {
    holds.push({
      code: "index_uninspectable",
      severity: "refuse",
      reason: "Worktree Git index could not be inspected.",
      fix: "Inspect and repair the worktree Git index with git status, then queue again.",
    });
  } else {
    indexInspection = indexResult.success;
    holds.push(...indexInspection.holds);
  }

  let status: string | null = null;
  let hasIgnored = false;
  const statusResult = yield* Effect.result(worktreeStatus(cwd));
  if (Result.isFailure(statusResult)) {
    holds.push({
      code: "status_uninspectable",
      severity: "refuse",
      reason: "Worktree status could not be inspected.",
      fix: "Inspect the checkout with git status and repair any repository errors, then queue again.",
    });
  } else {
    status = statusResult.success;
    const statusRecords = status.split("\0").filter(Boolean);
    let dirtyCount = 0;
    for (let i = 0; i < statusRecords.length; i++) {
      const record = statusRecords[i]!;
      if (record.startsWith("!! ")) {
        hasIgnored = true;
        continue;
      }
      dirtyCount++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (dirtyCount > 0) {
      holds.push({
        code: "dirty_worktree",
        severity: "refuse",
        count: dirtyCount,
        reason: `Worktree contains ${dirtyCount} tracked or untracked local ${dirtyCount === 1 ? "change" : "changes"}.`,
        fix: "Commit, stash, or remove local tracked/untracked changes, then queue again.",
      });
    }
  }

  if (!saveIgnored) {
    if (setupProof?.inPlace) {
      holds.push({
        code: "setup_in_place_requires_save_ignored",
        severity: "held",
        reason: "Worktree dependencies were installed in place and --save-ignored was not set.",
        fix: "Queue again with --save-ignored to preserve ignored files, or remove the in-place setup proof.",
      });
    } else if (hasIgnored && !hasSetupProofFile) {
      holds.push({
        code: "unpreserved_ignored_files",
        severity: "refuse",
        reason: "Worktree contains ignored local files and --save-ignored was not set.",
        fix: "Queue again with --save-ignored to preserve ignored files in a private backup, or remove them.",
      });
    }
  }

  if (
    indexInspection !== null &&
    !indexInspection.holds.some((hold) => hold.code === "incomplete_index")
  ) {
    const metadataHold = yield* trackedPosixMetadataHold(cwd, indexInspection.index);
    if (metadataHold) {
      holds.push({
        code: "tracked_posix_metadata",
        severity: "refuse",
        reason: metadataHold,
        fix: "Remove custom extended attributes, resource forks, or ACLs from the named tracked file, then queue again.",
      });
    }
    const windowsHold = yield* windowsWorkingTreeHold({
      cwd,
      trackedLinks: indexInspection.trackedLinks,
      setupProof,
      fullBackup: saveIgnored,
      hasStatus: status === null ? true : status.length > 0,
    });
    if (windowsHold) {
      holds.push({
        code: "windows_working_tree_metadata",
        severity: "refuse",
        reason: windowsHold,
        fix: "Remove alternate data streams, unexpected reparse points, or unverifiable entries on Windows, then queue again.",
      });
    }
  }

  return { holds, setupProof, hasSetupProofFile, status };
});

// An interrupted removal lasts longer than the approval that first checked these refs.
const releaseHistory = Effect.fn("WorktreeRelease.inspectHistory")(function* (input: {
  request: ReleaseRequest;
  projectRoot: string;
  cwd: string;
  admin: string;
  common: string;
  staged?: true;
}) {
  const { request, projectRoot, cwd, admin, common, staged } = input;
  const readHistoryGit: HistoryGitReader = (args, options) =>
    readGit(cwd, staged ? ["--git-dir", admin, "--work-tree", cwd, ...args] : args, options);
  const repositoryHold = yield* releaseRepositoryHold(request, staged ? projectRoot : cwd, common);
  if (repositoryHold) return repositoryHold;
  const anchors = yield* releaseAnchors(request, readHistoryGit);
  if (typeof anchors === "string") return anchors;
  const currentHead = (yield* readHistoryGit(["rev-parse", "--verify", "HEAD"])).trim();
  if (!oid.test(currentHead)) return "worktree history could not be inspected";
  const inspected = yield* inspectAdminDirectory({
    cwd,
    projectRoot,
    admin,
    currentHead,
    initialLocalTips: [request.head, currentHead],
    ...(staged ? { staged } : {}),
    readHistoryGit,
  });
  if (inspected.holds.length > 0) return inspected.holds[0]!.reason;
  const allTips = [...new Set([...inspected.localTips, ...inspected.fetchTips])];
  const revList = yield* Effect.result(
    readHistoryGit(["rev-list", "--max-count=1", ...allTips, "--not", ...anchors]),
  );
  if (Result.isFailure(revList)) {
    const fetchOnlyTips = [...inspected.fetchTips].filter((tip) => !inspected.localTips.has(tip));
    const objects = yield* Effect.result(
      inspectTipObjects(readHistoryGit, inspected.localTips, fetchOnlyTips),
    );
    if (Result.isSuccess(objects)) {
      if (objects.success.missingFetchCount > 0) {
        const count = objects.success.missingFetchCount;
        return `FETCH_HEAD references ${count} missing Git ${count === 1 ? "object" : "objects"}`;
      }
      if (objects.success.missingLocalCount > 0) {
        const count = objects.success.missingLocalCount;
        return `worktree history references ${count} missing Git ${count === 1 ? "object" : "objects"}`;
      }
    }
    return yield* revList.failure;
  }
  if (revList.success.trim()) return "worktree has commits outside the durable ref";
  return { setupProof: inspected.setupProof };
});

export const releaseHold = Effect.fn("WorktreeRelease.inspect")(function* (
  request: ReleaseRequest,
  projectRoot: string,
) {
  const cwd = request.worktreePath;
  if (request.family && !(yield* supportsFamilyCheckoutHook((args) => readGit(cwd, args))))
    return familyHookUnavailable;
  const registration = yield* registeredReleaseCheckout(request, projectRoot);
  if (typeof registration === "string") return registration;
  const { admin, common } = registration;
  const history = yield* releaseHistory({ request, projectRoot, cwd, admin, common });
  if (typeof history === "string") return history;
  const { setupProof } = history;
  const indexInspection = yield* inspectTrackedIndex(cwd);
  if (indexInspection.holds.length > 0) return indexInspection.holds[0]!.reason;
  const { index, trackedLinks } = indexInspection;
  const status = yield* worktreeStatus(cwd);
  if (status.split("\0").some((record) => record && !record.startsWith("!! ")))
    return "worktree contains tracked, untracked or ignored local data";
  if (request.requiresSetupProof && !setupProof)
    return "worktree setup metadata requires its owner";
  const fullBackup = request.savedFiles !== undefined && !request.savedSetupExtras;
  const windowsHold = yield* windowsWorkingTreeHold({
    cwd,
    trackedLinks,
    setupProof,
    fullBackup,
    hasStatus: Boolean(status),
  });
  if (windowsHold) return windowsHold;
  const ignoredCopyHold = (savedFiles: string, records: string) =>
    inspectIgnored(cwd, savedFiles, records).pipe(
      Effect.map((matches) => (matches ? null : IGNORED_COPY_HOLD)),
      Effect.catch((error) =>
        Effect.succeed(
          failedCheckHold(
            IGNORED_COPY_HOLD,
            "comparing ignored files with their preserved copy",
            error,
          ),
        ),
      ),
    );
  if (request.savedFiles && !request.savedSetupExtras) {
    const hold = status ? yield* ignoredCopyHold(request.savedFiles, status) : null;
    if (hold) return hold;
  } else if (status || setupProof || request.savedSetupExtras) {
    // An in-place receipt only authorizes a setup retry. It never vouches for the installed files.
    if (!setupProof || setupProof.inPlace)
      return "worktree contains tracked, untracked or ignored local data";
    const checked = yield* Effect.result(setupExtras(setupProof, cwd, status));
    if (Result.isFailure(checked))
      return safeSetupFailureHold(
        SETUP_OUTPUT_HOLD,
        "verifying standard setup output",
        checked.failure,
      );
    const extras = checked.success;
    if (extras === null) return SETUP_OUTPUT_HOLD;
    if (extras) {
      const hold = request.savedFiles
        ? yield* ignoredCopyHold(request.savedFiles, extras)
        : IGNORED_COPY_HOLD;
      if (hold) return hold;
      if (windowsSetupHost) {
        // Setup output is vouched for by the receipt. Anything added inside it is ordinary data.
        const additions = setupAdditionsInside(setupProof, extras);
        if (additions.length) {
          const hold = yield* windowsInspectionHold(
            cwd,
            { targets: additions },
            "Windows worktree contains data or filesystem entries that could not be verified",
          );
          if (hold) return hold;
        }
      }
    }
  }
  const metadataHold = yield* trackedPosixMetadataHold(cwd, index);
  if (metadataHold) return metadataHold;

  // Filesystem and history inspection may take minutes. Bind the resulting clearance to the
  // original linked checkout, branch and commit again immediately before returning it.
  const finalRegistration = yield* registeredReleaseCheckout(request, projectRoot);
  if (typeof finalRegistration === "string") return finalRegistration;
  if (finalRegistration.admin !== admin || finalRegistration.common !== common)
    return "checkout registration changed";
  const branchRef = "refs/heads/" + request.branch;
  const binding = gitOutputLine(
    yield* readGit(cwd, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]),
  ).split(/\r?\n/);
  // A detached HEAD resolves to "HEAD". Also reject a new symbolic alias of the approved branch.
  if (
    binding.length !== 2 ||
    binding[1] !== branchRef ||
    gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "--no-recurse", "HEAD"])) !== branchRef
  )
    return "checkout branch changed since release was queued";
  if (binding[0] !== request.head) return "checkout HEAD changed since release was queued";
  return null;
});
