// @effect-diagnostics nodeBuiltinImport:off
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { gitOutputLine } from "@t3tools/shared/git";
import * as NodePath from "node:path";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  OrchestrationV2AppThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { STATE_DB_FILENAME, WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { retiredBranchRef, savedWorkIntent } from "./worktreeProvenance.ts";
import { existingWorkspacePath, resolveWorkspacePath } from "./workspaceLease.ts";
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
  modeBinding,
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
import { shellLatestRunIdSql } from "../orchestration-v2/shellLatestRun.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { matchesSavedCaches, savedCacheDigest } from "./setupCacheBackup.ts";
import {
  inspectTrackedModes,
  modeError,
  reproduceTrackedModes,
  trackedFiles,
  verifyRestoredModes,
  type TrackedFiles,
} from "./worktreeModes.ts";
import {
  allCompleted,
  BackupLinks,
  createEntryBudget,
  discardCopies,
  isWorktreeEntryError,
  namingEntry,
  inodeKey,
  preserveGroup,
  verifyCopies,
  verifySavedPair,
  type BackupGroup,
  type SavedCopy,
  type WorktreeEntryError,
} from "./worktreeBackup.ts";
import { gitErrorLines } from "../vcs/GitVcsDriverCore.ts";
import { isSharedIndex } from "../vcs/gitAdministration.ts";
import { checkError, type CheckFix } from "../../../../scripts/lib/check-error.ts";
import { matchesFilesystemIdentity } from "../../../../scripts/lib/worktree-identity.ts";
import {
  canGiveGroup,
  inspectPosixMetadata,
  octalMode,
} from "../../../../scripts/lib/posix-worktree-metadata.ts";
import { reconcileIdleInstall } from "../../../../scripts/lib/install-worktree-dependencies.ts";
import {
  hasSetupOnlyStatus,
  idleInstallName,
  inspectSetupProof,
  readSetupProof,
  sameSetupFile,
  setupProofName,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import { SETUP_STEP_LIMIT_MS } from "../../../../scripts/lib/worktree-setup-progress.ts";
import {
  checkWindowsWorktreeFiles,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "../../../../scripts/lib/windows-worktree-files.ts";
import {
  checkoutDirectoryIdentity,
  clearWindowsRemovalLock,
  gitFileIdentity,
  maxWorktreeMetadataBytes,
  ownsWindowsRemovalLock,
  prepareLinkedWorktreeRemoval,
  preserveGcLog,
  readWorktreeTips,
  removeEmptyWindowsRemovalStage,
  savedGcLogPath,
  WorktreeMetadata,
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

class IdleInstallReconcileError extends Schema.TaggedError<IdleInstallReconcileError>()(
  "IdleInstallReconcileError",
  { cause: Schema.Defect() },
) {}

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
  readonly restore?: ReleaseRequest;
  /** A claimed removal may resume the original checkout only after a read-only verification. */
  readonly original?: ReleaseRequest & {
    readonly backupDirectory: string;
  };
  /**
   * The checkout was reserved for setup, which may already have edited tracked files. A "verified"
   * one was complete by then, so a tracked file missing from it was deleted since.
   */
  readonly setup?: "reserved" | "verified";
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

const umaskHold = ({ posixUmask }: ReleaseRequest) => {
  if (posixUmask === undefined || (!windowsSetupHost && posixUmask === process.umask()))
    return null;
  return `Server umask changed. This release requires umask ${octalMode(posixUmask)}. Check the server's permissions before retrying.`;
};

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
  const owned = Effect.gen(function* () {
    const hold = umaskHold(request);
    // Git can recreate a released checkout in an existing empty directory.
    if (hold && (!checkoutExists || stage === "released" || stage === "restoring"))
      return yield* new GitCommandError({
        operation: "WorktreeRelease.readReceipt",
        command: "restore",
        cwd: canonical,
        detail: hold,
      });
    return { request, contents, stage, workspace: row };
  });
  const branchMatches = request.savedWork?.detached
    ? thread.branch === null
    : request.branch === thread.branch;
  if (branchMatches) {
    if (!request.family) {
      if (request.threadId === thread.id) return yield* owned;
    } else {
      // Forks copy the source checkout. Roots, paths or branches alone can also belong to strangers.
      const members = new Map(request.family.map((member) => [member.threadId, member]));
      const seen = new Set<ThreadId>();
      let current: RestoreThread | null = thread;
      while (current && !seen.has(current.id) && current.projectId === thread.projectId) {
        const member = members.get(current.id);
        if (member?.projectId === thread.projectId) return yield* owned;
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
          return yield* owned;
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

const readGit = Effect.fn("WorktreeRelease.readGit")(function* (
  cwd: string,
  args: string[],
  options: {
    readonly maxOutputBytes?: number;
    readonly stdin?: string;
    readonly indexFile?: string;
  } = {},
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* git
    .execute({
      operation: "WorktreeRelease.inspect",
      cwd,
      env: {
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
      },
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
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    })
    .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
  const stderr = result.stderr.trim();
  if (result.stdoutTruncated || result.stderrTruncated || stderr !== "") {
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
  return result.stdout;
});

const trackedIndex = (cwd: string) =>
  readGit(cwd, ["ls-files", "-v", "--stage", "-z"], { maxOutputBytes: 64 * 1024 * 1024 });

const reproduceModes = (
  cwd: string,
  files: TrackedFiles,
  index: string,
  trial: boolean,
  serverUmask?: number,
) =>
  reproduceTrackedModes(
    cwd,
    files,
    index,
    (args, stdin) => readGit(cwd, args, { stdin }),
    trial,
    serverUmask,
  );

// Runs before the backup, so a checkout that cannot be released leaves none behind. A request
// this one replaces keeps its backup, so its copies of pnpm aliases are counted from `backups`.
const checkModes = Effect.fn("WorktreeRelease.checkModes")(function* (
  request: ReleaseRequest,
  backups: string,
) {
  if (windowsSetupHost) return undefined;
  const cwd = request.worktreePath;
  const index = yield* trackedIndex(cwd);
  const files = yield* inspectTrackedModes(cwd, index, true, {
    serverUmask: request.posixUmask,
    backups,
  });
  if (!files.length) return undefined;
  if (!(yield* supportsFamilyCheckoutHook((args) => readGit(cwd, args))))
    return yield* modeError(cwd, familyHookUnavailable);
  const registration = yield* registeredReleaseCheckout(request, cwd);
  if (typeof registration === "string") return yield* modeError(cwd, registration);
  yield* readGit(cwd, ["diff-index", "--cached", "--quiet", request.head, "--"]).pipe(
    Effect.mapError((cause) =>
      modeError(cwd, "Cannot verify the index against HEAD. Check for staged changes.", cause),
    ),
  );
  if (index.split("\0").some((row) => row.endsWith("\t" + T3_PROJECT_FILE_NAME))) {
    const config = yield* readGit(cwd, ["show", request.head + ":" + T3_PROJECT_FILE_NAME]);
    if (parseT3ProjectFile(config)?.worktreeSparsePatternsPath !== undefined)
      return yield* modeError(cwd, "Sparse checkout cannot guarantee the saved permissions.");
  }
  yield* reproduceModes(cwd, files, index, true, request.posixUmask);
  return { registration, files };
});

// The binding covers the backup, so it is computed after it. The server inspects again at removal.
const bindModes = Effect.fn("WorktreeRelease.bindModes")(function* (
  request: ReleaseRequest,
  checked: Effect.Success<ReturnType<typeof checkModes>>,
) {
  if (!checked) return request;
  const { registration, files } = checked;
  const captured = {
    ...request,
    directoryIdentity: yield* checkoutDirectoryIdentity(request.worktreePath),
    trackedModesV1: {
      ...registration,
      registration: yield* gitFileIdentity(NodePath.join(registration.admin, "gitdir")),
      files,
      binding: "",
    },
  };
  captured.trackedModesV1.binding = modeBinding(captured);
  return captured;
});

const isGitCommandError = Schema.is(GitCommandError);
const modeFailure = (cwd: string) => (error: unknown) =>
  isGitCommandError(error) && error.operation === "WorktreeRelease.trackedModes"
    ? error
    : modeError(cwd, "Cannot verify the checkout or restore a trial copy.", error);

const sameTrackedFiles = Schema.toEquivalence(trackedFiles);
const withoutChangeTimes = (files: TrackedFiles) =>
  files.map((file) => ({ ...file, source: file.source.slice(0, file.source.indexOf("/")) }));

// Each pnpm alias the backup links changes the change time a captured tracked file records, so
// the files are captured again once the backup exists. Nothing else about them may change.
const recaptureModes = Effect.fn("WorktreeRelease.recaptureModes")(function* (
  request: ReleaseRequest,
  checked: NonNullable<Effect.Success<ReturnType<typeof checkModes>>>,
  backups: string,
) {
  const cwd = request.worktreePath;
  const files = yield* inspectTrackedModes(cwd, yield* trackedIndex(cwd), true, {
    serverUmask: request.posixUmask,
    backups,
  });
  if (!sameTrackedFiles(withoutChangeTimes(files), withoutChangeTimes(checked.files)))
    return yield* modeError(cwd, "Tracked files changed while their backup was made.");
  return { ...checked, files };
});
const verifyOriginalModes = Effect.fn("WorktreeRelease.verifyOriginalModes")(
  function* (
    request: ReleaseRequest,
    registration: { admin: string; common: string },
    index: string,
    backups: string | undefined,
  ) {
    const saved = request.trackedModesV1;
    const cwd = request.worktreePath;
    const hold = umaskHold(request);
    if (hold) return hold;
    if (!saved) return yield* trackedPosixMetadataHold(cwd, index, { backups });
    if (
      windowsSetupHost ||
      saved.binding !== modeBinding(request) ||
      saved.common !== registration.common ||
      saved.admin !== registration.admin ||
      saved.registration !== (yield* gitFileIdentity(NodePath.join(registration.admin, "gitdir")))
    )
      return "tracked permissions belong to a different checkout or release request";
    yield* readGit(cwd, ["diff-index", "--cached", "--quiet", request.head, "--"]);
    const current = yield* inspectTrackedModes(cwd, index, true, { backups });
    if (!sameTrackedFiles(current, saved.files))
      return "tracked files or their permissions changed since release was queued";
    return null;
  },
  Effect.catch((error) =>
    Effect.succeed(
      failedCheckHold(
        "tracked POSIX metadata could not be preserved",
        "verifying tracked permissions",
        error,
      ),
    ),
  ),
);

export const trackedPosixMetadataHold = Effect.fn("WorktreeRelease.trackedPosixMetadataHold")(
  function* (
    cwd: string,
    index?: string,
    options?: { readonly allowFlagged?: boolean; readonly backups?: string | undefined },
  ) {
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
            backups: options?.backups,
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
      failedCheckHold(
        "tracked POSIX metadata could not be preserved",
        "reading the worktree index",
        error,
      ),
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
  // One at a time, so that a retry names the same key when several are wrong.
  const [name, ref, legacyName] = yield* Effect.all([
    read("t3-merge-base"),
    read("t3-merge-base-ref"),
    read("gh-merge-base"),
  ]);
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
    const file = yield* readRegularMetadataFile(pointer, 64 * 1024);
    if (file.kind !== "ok") continue;
    const line = gitOutputLine(file.bytes.toString("utf8"));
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
    const backlink = yield* readRegularMetadataFile(NodePath.join(admin, "gitdir"), 64 * 1024);
    if (backlink.kind !== "ok") continue;
    const back = gitOutputLine(backlink.bytes.toString("utf8"));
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
  const detached = request.savedWork?.detached === true;
  const branchRef = detached ? "HEAD" : "refs/heads/" + request.branch;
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
    (!detached &&
      gitOutputLine(yield* stagedGit(["symbolic-ref", "--no-recurse", "HEAD"])) !== branchRef)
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
      if (!request.savedWork?.detached && fields.includes("branch refs/heads/" + request.branch))
        branchRegistered = true;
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
  copies: SavedCopy[];
  allocatedBytes: number;
};

export const WorktreeBackupInventoryLimit = Context.Reference<number>(
  "t3/workspace/WorktreeBackupInventoryLimit",
  { defaultValue: () => 2_000_000 },
);

export const WorktreeBackupBatchTimeout = Context.Reference<Duration.Input>(
  "t3/workspace/WorktreeBackupBatchTimeout",
  { defaultValue: () => "30 seconds" },
);

export const WorktreeBackupInventoryTimeout = Context.Reference<Duration.Input>(
  "t3/workspace/WorktreeBackupInventoryTimeout",
  { defaultValue: () => "10 minutes" },
);

export const WorktreeBackupCacheTimeout = Context.Reference<Duration.Input>(
  "t3/workspace/WorktreeBackupCacheTimeout",
  { defaultValue: () => "10 minutes" },
);

const normalizeRelative = (relative: string, sep: string = NodePath.sep) =>
  sep === "/" ? relative : relative.split(sep).join("/");

const displayRelativePath = (relative: string) => {
  const trimmed =
    relative.length <= 720 ? relative : `${relative.slice(0, 360)}...${relative.slice(-360)}`;
  const escaped = JSON.stringify(trimmed).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return escaped.length <= 360 ? escaped : `${escaped.slice(0, 140)}...${escaped.slice(-217)}`;
};

const displayToken = (value: string) => {
  const singleLine = value
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return singleLine.length <= 200
    ? singleLine
    : `${singleLine.slice(0, 120)}...${singleLine.slice(-77)}`;
};

type PathApi = Pick<typeof NodePath.posix, "dirname" | "relative" | "sep">;

const toRelativePosix = (base: string, target: string, pathApi: PathApi = NodePath) =>
  normalizeRelative(pathApi.relative(base, target), pathApi.sep);

const GNU_TAR_NAMED_ESCAPES: Readonly<Record<number, string>> = {
  0x07: "\\a",
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\v",
  0x0c: "\\f",
  0x0d: "\\r",
  0x3a: "\\:",
  0x5c: "\\\\",
};

// Matches GNU tar's C-locale quotearg escaping (named control escapes + octal non-ASCII) for matching only.
const gnuTarCQuote = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  let out = "";
  for (const byte of bytes) {
    const named = GNU_TAR_NAMED_ESCAPES[byte];
    if (named !== undefined) out += named;
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(byte);
  }
  return out;
};

// Matches GNU tar's UTF-8 locale quoting where control characters, colons and backslashes are escaped while UTF-8 stays literal.
const gnuTarControlQuote = (value: string) => {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    const named = GNU_TAR_NAMED_ESCAPES[code];
    if (named !== undefined) out += named;
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return out;
};

// GNU tar formats member errors as `<prog>: <escaped-path>: <detail>`, escaping every `:` as `\:` and `\` as `\\`.
const parseGnuTarStderrLine = (
  line: string,
): { readonly encodedPath: string; readonly suffix: string } | undefined => {
  const progSep = line.indexOf(": ");
  if (progSep === -1) return undefined;
  const rest = line.slice(progSep + 2);
  let backslashes = 0;
  for (let index = 0; index < rest.length - 1; index++) {
    const ch = rest[index];
    if (ch === "\\") {
      backslashes++;
      continue;
    }
    if (ch === ":" && rest[index + 1] === " " && backslashes % 2 === 0) {
      const encodedPath = rest.slice(0, index);
      const suffix = rest.slice(index + 2);
      return encodedPath && suffix ? { encodedPath, suffix } : undefined;
    }
    backslashes = 0;
  }
  return undefined;
};

const errorStderrLines = (error: unknown): string[] => {
  if (!(error instanceof Error) || !("stderr" in error)) return [];
  const raw = Buffer.isBuffer(error.stderr)
    ? error.stderr.toString("utf8")
    : typeof error.stderr === "string"
      ? error.stderr
      : "";
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
};

// Matches a complete path field in POSIX tool stderr (`<tool>: <path>: <msg>` or `<tool>: <msg>: '<path>'`)
// and returns ONLY the non-empty associated diagnostic clause, never the path itself.
const matchStderrPathField = (line: string, needle: string): string | undefined => {
  if (!needle) return undefined;
  const firstSep = line.indexOf(": ");
  let from = 0;
  while (from <= line.length - needle.length) {
    const index = line.indexOf(needle, from);
    if (index === -1) return undefined;
    const end = index + needle.length;
    const before = line.slice(0, index);
    if (before.endsWith(": '") || before.endsWith(': "')) {
      const quote = before.at(-1)!;
      if (line[end] === quote) {
        const afterQuote = end + 1;
        if (afterQuote === line.length) {
          const prefix = before.slice(0, -3);
          const firstColon = prefix.indexOf(": ");
          const clause = firstColon === -1 ? prefix : prefix.slice(firstColon + 2);
          if (clause) return clause;
        }
        if (line.startsWith(": ", afterQuote)) {
          const clause = line.slice(afterQuote + 2);
          if (clause) return clause;
        }
      }
    } else if (index === 0 || (firstSep !== -1 && index === firstSep + 2)) {
      if (line.startsWith(": ", end)) {
        const clause = line.slice(end + 2);
        if (clause) return clause;
      }
    }
    from = index + 1;
  }
  return undefined;
};

const matchUnambiguousStderrEntry = <K extends string>(
  stderrLines: readonly string[],
  candidates: ReadonlyArray<{ readonly key: K; readonly needle: string }>,
  options: { readonly preferSingleClause: boolean },
): { readonly key?: K; readonly suffix?: string } => {
  for (const line of stderrLines) {
    const matchesByKey = new Map<K, string>();
    for (const candidate of candidates) {
      if (matchesByKey.has(candidate.key)) continue;
      const suffix = matchStderrPathField(line, candidate.needle);
      if (suffix !== undefined) matchesByKey.set(candidate.key, suffix);
    }
    if (matchesByKey.size === 0) continue;
    const entries = [...matchesByKey.entries()];
    if (entries.length === 1) {
      return { key: entries[0]![0], suffix: entries[0]![1] };
    }
    if (options.preferSingleClause) {
      // Darwin `ls` and `ln` format `<prog>: <path>: <strerror>` with a single terminal clause; resolve path boundaries without relying on reason recognition.
      const singleClause = entries.filter(([, suffix]) => !suffix.includes(": "));
      if (singleClause.length === 1) {
        return { key: singleClause[0]![0], suffix: singleClause[0]![1] };
      }
    }
    return { suffix: stderrDiagnosticClause(line) };
  }
  return {};
};

const stderrDiagnosticClause = (line: string) => {
  const lastSeparator = line.lastIndexOf(": ");
  return lastSeparator === -1 ? line : line.slice(lastSeparator + 2);
};

const RECOGNIZED_POSIX_REASONS: ReadonlyArray<
  readonly [pattern: RegExp, label: string, code?: string]
> = [
  [/operation not permitted/i, "Operation not permitted", "EPERM"],
  [/permission denied/i, "Permission denied", "EACCES"],
  [/no such file or directory/i, "No such file or directory", "ENOENT"],
  [/file exists/i, "File exists", "EEXIST"],
  [/not a directory/i, "Not a directory", "ENOTDIR"],
  [/is a directory/i, "Is a directory", "EISDIR"],
  [/too many links/i, "Too many links", "EMLINK"],
  [/no space left on device/i, "No space left on device", "ENOSPC"],
  [/dis[ck] quota exceeded/i, "Disk quota exceeded", "EDQUOT"],
  [/read-only file system/i, "Read-only file system", "EROFS"],
  [/input\/output error/i, "Input/output error", "EIO"],
  [/cross-device link/i, "Cross-device link", "EXDEV"],
  [/too many levels of symbolic links/i, "Too many levels of symbolic links", "ELOOP"],
  [/file name too long/i, "File name too long", "ENAMETOOLONG"],
  [/device or resource busy/i, "Device or resource busy", "EBUSY"],
  [/resource busy/i, "Resource busy", "EBUSY"],
  [/attribute not found|no such xattr|no data available/i, "Attribute not found"],
  [/operation not supported|not supported/i, "Operation not supported"],
  [/invalid argument/i, "Invalid argument"],
  [/directory not empty/i, "Directory not empty"],
  [/text file busy/i, "Text file busy", "ETXTBSY"],
  [/function not implemented/i, "Function not implemented"],
  [/cannot stat/i, "Cannot stat entry"],
  [/cannot open/i, "Cannot open entry"],
];

const findStderrReason = (text: string) =>
  RECOGNIZED_POSIX_REASONS.find(([pattern]) => pattern.test(text));
const recognizedStderrReason = (text: string) => findStderrReason(text)?.[1];

const errnoNames = new Map(
  Object.entries(NodeOS.constants.errno).map(([name, value]) => [-value, name]),
);

const errnoCode = (error: object): string | undefined => {
  if (
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z][A-Z0-9_]{1,48}$/.test(error.code)
  )
    return error.code;
  // libuv has no name for some system errors, such as a reached quota, and gives only the number.
  return "errno" in error && typeof error.errno === "number"
    ? errnoNames.get(error.errno)
    : undefined;
};

function* causeChain(error: unknown) {
  for (let current = error, depth = 0; current instanceof Object && depth < 8; depth++) {
    yield current;
    current = "cause" in current ? current.cause : undefined;
  }
}

const findInCauses = <A>(error: unknown, find: (current: object) => A | undefined) => {
  for (const current of causeChain(error)) {
    const found = find(current);
    if (found !== undefined) return found;
  }
  return undefined;
};

const errorErrnoCode = (error: unknown) => findInCauses(error, errnoCode);

const failedEntry = (error: unknown) =>
  findInCauses(error, (current) => (isWorktreeEntryError(current) ? current : undefined));

// The metadata inspector reports its own limit as a DOMException, not as Effect's error.
const isTimedOut = (error: unknown) =>
  findInCauses(
    error,
    (current) =>
      Cause.isTimeoutError(current) ||
      (current instanceof Error && current.name === "TimeoutError") ||
      undefined,
  ) === true;

const recognizedErrorReason = (error: unknown, diagnosticText?: string): string => {
  if (isTimedOut(error)) return "timed out";
  for (const current of causeChain(error)) {
    if (current instanceof Error) {
      if ("safeReason" in current && typeof current.safeReason === "string")
        return current.safeReason;
      if (isGitCommandError(current))
        return `Git failed in ${current.operation} (${current.reason ?? `exit code ${current.exitCode ?? "unknown"}`})`;
      const code = errnoCode(current);
      if (code) {
        const prefix = current.message.split(", ")[0] ?? "";
        if (prefix.startsWith(`${code}:`) && /^[A-Z][A-Z0-9_]{1,48}: [a-zA-Z0-9 _-]+$/.test(prefix))
          return prefix;
        return code;
      }
      if (diagnosticText !== undefined) {
        const matched = diagnosticText ? recognizedStderrReason(diagnosticText) : undefined;
        if (matched) return matched;
      } else {
        for (const line of errorStderrLines(current)) {
          const matched = recognizedStderrReason(stderrDiagnosticClause(line));
          if (matched) return matched;
        }
      }
      if ("cmd" in current || current.message.startsWith("Command failed:")) {
        if (
          "signal" in current &&
          typeof current.signal === "string" &&
          /^[A-Z0-9_]{1,24}$/.test(current.signal)
        ) {
          return `terminated by ${current.signal}`;
        }
        if ("code" in current && typeof current.code === "number") {
          return `exited with code ${current.code}`;
        }
        if ("killed" in current && current.killed === true) {
          return "process killed or timed out";
        }
        return "command failed";
      }
      if (current instanceof SyntaxError) {
        return "malformed JSON";
      }
    }
  }
  if (diagnosticText !== undefined) {
    return (
      (diagnosticText ? recognizedStderrReason(diagnosticText) : undefined) ??
      "unexpected tool output"
    );
  }
  return "unexpected error";
};

const setupProofFailureReason = (error: unknown): string =>
  isTimedOut(error)
    ? "verification timed out"
    : findInCauses(error, (current) => current instanceof SyntaxError || undefined)
      ? "setup proof is malformed"
      : recognizedErrorReason(error);

const retryAfterClearing = (saveIgnored: boolean) =>
  saveIgnored
    ? "retry release-worktree with --save-ignored (or omit --save-ignored / pass --no-save-ignored only if the remaining checkout has no ignored files outside verified setup output)"
    : "retry release-worktree";

const retrySameRelease = (saveIgnored: boolean) =>
  saveIgnored ? "retry release-worktree with --save-ignored" : "retry release-worktree";

const specialFileKind = (stat: NodeFS.BigIntStats) =>
  stat.isFIFO()
    ? "FIFO"
    : stat.isSocket()
      ? "socket"
      : stat.isBlockDevice()
        ? "block device"
        : stat.isCharacterDevice()
          ? "character device"
          : "special entry";

class InventoryIssue extends Schema.TaggedError<InventoryIssue>()("WorktreeInventoryIssue", {
  check: Schema.String,
  detail: Schema.String,
  remedy: Schema.String,
  relativePath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}
const isInventoryIssue = Schema.is(InventoryIssue);

const findInventoryIssue = (error: unknown) =>
  findInCauses(error, (current) => (isInventoryIssue(current) ? current : undefined));

const backupOperation = Schema.Literals(["inventory", "capture", "verification"]);
type BackupOperation = typeof backupOperation.Type;

const annotateRefusalSpan = (operation: BackupOperation, issue: InventoryIssue) =>
  Effect.annotateCurrentSpan({
    "worktreeRelease.refusal.operation": operation,
    "worktreeRelease.refusal.check": issue.check,
    ...(issue.relativePath === undefined
      ? {}
      : { "worktreeRelease.refusal.path": displayRelativePath(issue.relativePath) }),
  });

const nestedRepositoryIssue = (relative: string, retry: string) => {
  const shown = displayRelativePath(relative);
  return new InventoryIssue({
    check: "nested-repository",
    relativePath: relative,
    detail: `nested repository at ${shown}`,
    remedy: `Move ${shown} outside the checkout (or remove it if it is regenerable dev state), then ${retry}.`,
  });
};

const backupRefusal: Record<BackupOperation, string> = {
  inventory: "Could not safely inspect all ignored files",
  capture: "Could not preserve ignored files by hard link or independent copy",
  verification: "Independent backup no longer matches the original files",
};

// Every refusal names its check, so its cause is an issue and never a raw error.
class BackupError extends Schema.TaggedError<BackupError>()("WorktreeBackupError", {
  operation: backupOperation,
  cause: InventoryIssue,
}) {
  override get message() {
    return `${backupRefusal[this.operation]}: ${this.cause.detail}. ${this.cause.remedy}`;
  }
}
const isBackupError = Schema.is(BackupError);

// What the system reports when a writer replaced, removed or locked an entry between two steps.
const CHANGED_ENTRY_CODES: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EBUSY",
  "EEXIST",
  "EISDIR",
  "ELOOP",
  "ENOENT",
  "ENOTDIR",
  "ETXTBSY",
]);

const outOfSpaceRemedy = (error: unknown, retrySame: string) => {
  const code = errorErrnoCode(error);
  return code === "ENOSPC" || code === "EDQUOT"
    ? `Free disk space on the volume that holds the T3 home, then ${retrySame}.`
    : undefined;
};

/**
 * Makes an entry and its saved copy agree on their owner. A copy in a group that this account
 * cannot give to the entry took it from the T3 home. The home can take the entry's group instead,
 * unless the account is not in that one either or the user differs as well.
 */
const ownerRemedy = (
  shown: string,
  { owner, currentOwner }: { readonly owner: string; readonly currentOwner: string | undefined },
  retryMoved: string,
) => {
  if (canGiveGroup(owner))
    return `Change the owner of ${shown} to ${owner} with chown -h, or move it outside the checkout, then ${retryMoved}.`;
  const [user, group] = currentOwner?.split(":") ?? [];
  return currentOwner !== undefined && user === owner.split(":")[0] && canGiveGroup(currentOwner)
    ? `Change the group of the T3 home release directory to ${group} with chgrp, or move ${shown} outside the checkout, then ${retryMoved}.`
    : `Move ${shown} outside the checkout, then ${retryMoved}.`;
};

/**
 * The step that clears a failure on an entry or on its saved copy. Moving the entry outside the
 * checkout clears any refusal about it. A narrower step is offered only when it is enough alone.
 */
const entryRemedy = (
  error: unknown,
  { relativePath, onSavedCopy }: Partial<Pick<WorktreeEntryError, "relativePath" | "onSavedCopy">>,
  retrySame: string,
  retryMoved: string,
) => {
  const shown = relativePath === undefined ? "ignored files" : displayRelativePath(relativePath);
  // A new copy takes its metadata from the T3 home, so nothing in the checkout needs a change.
  const place = onSavedCopy ? "the T3 home release directory" : shown;
  const orMove = onSavedCopy
    ? `, then ${retrySame}.`
    : `, or move it outside the checkout, then ${retryMoved}.`;
  const fix = (name: keyof CheckFix) =>
    findInCauses(error, (current) => {
      const value = (current as CheckFix)[name];
      return typeof value === "string" ? value : undefined;
    });
  if (isTimedOut(error))
    return `Check for a slow disk or mount, or move ${relativePath === undefined ? "large files" : shown} outside the checkout, then ${retryMoved}.`;
  const tool = fix("tool");
  if (tool !== undefined) return `Check that ${tool} runs on this machine, then ${retrySame}.`;
  const clearing = fix("clearing");
  if (clearing !== undefined) return `Clear the ${clearing} on ${place}${orMove}`;
  const owner = fix("owner");
  if (owner !== undefined)
    return ownerRemedy(shown, { owner, currentOwner: fix("currentOwner") }, retryMoved);
  const outOfSpace = outOfSpaceRemedy(error, retrySame);
  if (outOfSpace !== undefined) return outOfSpace;
  const code = errorErrnoCode(error);
  if (code === undefined || CHANGED_ENTRY_CODES.has(code))
    return `Stop writers modifying ${place}, then ${retrySame}.`;
  switch (code) {
    case "EPERM":
    case "EACCES":
      if (windowsSetupHost)
        return `Give ${place} to the account that runs this command with takeown (add /A in an elevated shell) and icacls /reset${orMove}`;
      return code === "EPERM"
        ? `Give ${place} to the user and group that run this command with chown -h and clear any immutable flag${orMove}`
        : `Give the account that runs this command access to ${place} with chmod, or with chown if another account owns it${orMove}`;
    case "EXDEV":
      return `Use a T3 home on the checkout's filesystem, or move ${shown} outside the checkout if only it is on another one, then ${retryMoved}.`;
  }
  return onSavedCopy
    ? `Check the volume that holds the T3 home, or move ${shown} outside the checkout, then ${retryMoved}.`
    : `Move ${shown} outside the checkout, then ${retryMoved}.`;
};

/**
 * Creates a private folder and its missing parents. Node's recursive `mkdir` reports a reached
 * quota, a read-only volume or a disk error as `ENOENT`, so this creates one level at a time.
 */
const makePrivateFolder = async (
  folder: string,
  mayCreateParent = NodePath.dirname(folder) !== folder,
): Promise<void> => {
  try {
    await NodeFSP.mkdir(folder, { mode: 0o700 });
  } catch (error) {
    const code = errorErrnoCode(error);
    if (code === "EEXIST" && (await NodeFSP.stat(folder)).isDirectory()) return;
    if (code !== "ENOENT" || !mayCreateParent) throw error;
    await makePrivateFolder(NodePath.dirname(folder));
    await makePrivateFolder(folder, false);
  }
};

/** Names the file, reason and remedy for a failure while saving files or checking their copies. */
const savedFileIssue = (
  operation: "capture" | "verification",
  error: unknown,
  saveIgnored: boolean,
) => {
  const entry = failedEntry(error);
  const relativePath = entry?.relativePath;
  const shown = relativePath === undefined ? "ignored files" : displayRelativePath(relativePath);
  const reason = `${entry?.onSavedCopy ? "saved copy: " : ""}${recognizedErrorReason(error)}`;
  const retrySame = retrySameRelease(saveIgnored);
  // Verification follows the symlink links, which already changed what the setup proof sealed.
  const retryMoved = operation === "capture" ? retryAfterClearing(saveIgnored) : retrySame;
  return new InventoryIssue({
    check: operation === "capture" ? "file-backup" : "independent-copy",
    ...(relativePath === undefined ? {} : { relativePath }),
    detail:
      operation === "capture"
        ? `could not back up ${shown} (${reason})`
        : `independent copy of ${shown} could not be verified (${reason})`,
    remedy: entryRemedy(error, entry ?? {}, retrySame, retryMoved),
    cause: error,
  });
};

export function parseDarwinDirectoryListing(
  stdout: string,
  relativePaths: readonly string[],
  saveIgnored = true,
): string[] {
  const trimmed = stdout.trimEnd();
  const lines = trimmed === "" ? [] : trimmed.split("\n");
  let line = 0;
  const retryClear = retryAfterClearing(saveIgnored);
  const retrySame = retrySameRelease(saveIgnored);
  const parseEntry = (relative: string, side: "source" | "backup") => {
    const shown = displayRelativePath(relative);
    const subject = side === "backup" ? `saved backup of ${shown}` : shown;
    // A backup folder is new, so metadata on it comes from the T3 home, not from the checkout.
    const remedyFor = (source: string, inherited: string) =>
      side === "backup"
        ? `${inherited} on the T3 home release directory, then ${retrySame}.`
        : `${source}, then ${retryClear}.`;
    const header = lines[line++];
    const match =
      header === undefined ? null : /^d[rwxstST-]{9}([@+]?) +\d+ +\d+ +\d+ +(\S+) +/.exec(header);
    if (!match) {
      throw new InventoryIssue({
        check: "directory-listing",
        relativePath: relative,
        detail: `unexpected directory listing for ${subject}`,
        remedy: `Move ${shown} outside the checkout, then ${retrySame}.`,
      });
    }
    const indicator = match[1]!;
    const flags = match[2]!;
    const attrs: Array<{ name: string; size: string }> = [];
    while (line < lines.length && lines[line]!.startsWith("\t")) {
      const attrMatch = /^\t(.+)\t *(\d+) *$/.exec(lines[line++]!);
      if (!attrMatch) {
        throw new InventoryIssue({
          check: "directory-extended-attribute",
          relativePath: relative,
          detail: `unreadable extended attribute on ${subject}`,
          remedy: remedyFor(`Move ${shown} outside the checkout`, "Check extended attributes"),
        });
      }
      attrs.push({ name: attrMatch[1]!, size: attrMatch[2]! });
    }
    let hasAcl = indicator === "+";
    while (line < lines.length && /^ \d+: /.test(lines[line]!)) {
      hasAcl = true;
      line++;
    }
    if (flags !== "-") {
      const safeFlags = displayToken(flags);
      throw new InventoryIssue({
        check: "directory-flags",
        relativePath: relative,
        detail: `directory flags (${safeFlags}) on ${subject}`,
        remedy: remedyFor(
          `Move ${shown} outside the checkout (or clear its BSD flags with chflags)`,
          "Clear BSD flags with chflags",
        ),
      });
    }
    if (hasAcl) {
      throw new InventoryIssue({
        check: "directory-acl",
        relativePath: relative,
        detail: `directory ACL on ${subject}`,
        remedy: remedyFor(
          `Move ${shown} outside the checkout (or remove its ACL with chmod -N)`,
          "Remove the inherited ACL with chmod -N",
        ),
      });
    }
    const extraAttrs = attrs.filter((attr) => attr.name !== "com.apple.provenance");
    if (extraAttrs.length > 0) {
      const safeNames = extraAttrs.slice(0, 5).map((attr) => displayToken(attr.name));
      const plural = extraAttrs.length === 1 ? "attribute" : "attributes";
      const isExclusionOnly = extraAttrs.every(
        (attr) =>
          attr.name === "com.apple.metadata:com_apple_backup_excludeItem" ||
          attr.name === "com.apple.fileprovider.ignore#P",
      );
      throw new InventoryIssue({
        check: "directory-extended-attribute",
        relativePath: relative,
        detail: `extra extended ${plural} ${safeNames.join(", ")} on ${subject}`,
        remedy: remedyFor(
          isExclusionOnly
            ? `Move ${shown} outside the checkout (or remove it if it is a regenerable build cache, or strip the listed extended ${plural} with xattr -d to back it up)`
            : `Move ${shown} outside the checkout (or strip the listed extended ${plural} with xattr -d to back it up)`,
          `Strip the listed extended ${plural} with xattr -d`,
        ),
      });
    }
    if (indicator === "@" && attrs.length === 0) {
      throw new InventoryIssue({
        check: "directory-extended-attribute",
        relativePath: relative,
        detail: `unverified extended attribute on ${subject}`,
        remedy: remedyFor(`Move ${shown} outside the checkout`, "Check extended attributes"),
      });
    }
    if (attrs.length > 1) {
      throw new InventoryIssue({
        check: "directory-extended-attribute",
        relativePath: relative,
        detail: `duplicate provenance attribute on ${subject}`,
        remedy: remedyFor(`Move ${shown} outside the checkout`, "Check extended attributes"),
      });
    }
    return attrs[0]?.size ?? null;
  };
  const stamped: string[] = [];
  for (const relative of relativePaths) {
    const size = parseEntry(relative, "source");
    if (parseEntry(relative, "backup") !== size) {
      const shown = displayRelativePath(relative);
      throw new InventoryIssue({
        check: "directory-provenance",
        relativePath: relative,
        detail: `saved directory provenance size differs at ${shown}`,
        remedy: `Move ${shown} outside the checkout (or recreate it inside this session), then ${retryClear}.`,
      });
    }
    if (size !== null) stamped.push("./" + relative);
  }
  if (line !== lines.length) {
    const last = relativePaths.at(-1);
    throw new InventoryIssue({
      check: "directory-listing",
      ...(last === undefined ? {} : { relativePath: last }),
      detail:
        last !== undefined
          ? `unexpected directory listing entries after ${displayRelativePath(last)}`
          : "unexpected directory listing",
      remedy: `${last !== undefined ? `Move ${displayRelativePath(last)} outside the checkout, then ` : ""}${retrySame}.`,
    });
  }
  return stamped;
}

export function parseLinuxPaxDirectoryArchive(
  stdout: Buffer,
  relativePaths: readonly string[],
  saveIgnored = true,
): void {
  const end = relativePaths.length * 512;
  if (
    stdout.length >= end + 512 &&
    relativePaths.every((_, index) => stdout[index * 512 + 156] === 53) &&
    stdout.subarray(end, end + 512).every((byte) => byte === 0)
  ) {
    return;
  }
  const retryClear = retryAfterClearing(saveIgnored);
  const retrySame = retrySameRelease(saveIgnored);
  let offset = 0;
  let dirIndex = 0;
  while (offset + 512 <= stdout.length) {
    const header = stdout.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const typeflag = header[156];
    const sizeField = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = sizeField ? Number.parseInt(sizeField, 8) : 0;
    const dataBlocks = Number.isFinite(size) && size > 0 ? Math.ceil(size / 512) * 512 : 0;
    if (typeflag === 120) {
      const relative = relativePaths[dirIndex] ?? relativePaths[0] ?? ".";
      const payload = stdout.subarray(offset + 512, offset + 512 + Math.max(0, size));
      const keys: string[] = [];
      let pos = 0;
      while (pos < payload.length) {
        const space = payload.indexOf(0x20, pos);
        if (space === -1) break;
        const len = Number.parseInt(payload.subarray(pos, space).toString("ascii"), 10);
        if (!Number.isInteger(len) || len <= space - pos || pos + len > payload.length) break;
        const record = payload.subarray(space + 1, pos + len);
        const eq = record.indexOf(0x3d);
        // Only record PAX keys; never decode or expose extended attribute values.
        if (eq !== -1) keys.push(record.subarray(0, eq).toString("utf8"));
        pos += len;
      }
      const xattrs: string[] = [];
      let hasAcl = false;
      let hasSelinux = false;
      for (const key of keys) {
        if (
          key.startsWith("SCHILY.acl.") ||
          key === "SCHILY.xattr.system.posix_acl_access" ||
          key === "SCHILY.xattr.system.posix_acl_default"
        ) {
          hasAcl = true;
        } else if (key === "RHT.security.selinux" || key === "SCHILY.xattr.security.selinux") {
          hasSelinux = true;
        } else if (key.startsWith("SCHILY.xattr.")) {
          xattrs.push(displayToken(key.slice("SCHILY.xattr.".length)));
        }
      }
      const shown = displayRelativePath(relative);
      if (xattrs.length > 0) {
        const listed = xattrs.slice(0, 5).join(", ");
        const plural = xattrs.length === 1 ? "attribute" : "attributes";
        throw new InventoryIssue({
          check: "directory-extended-attribute",
          relativePath: relative,
          detail: `extra extended ${plural} ${listed} on ${shown}`,
          remedy: `Move ${shown} outside the checkout (or remove the listed extended ${plural} to back it up), then ${retryClear}.`,
        });
      }
      if (hasAcl) {
        throw new InventoryIssue({
          check: "directory-acl",
          relativePath: relative,
          detail: `POSIX ACL on ${shown}`,
          remedy: `Move ${shown} outside the checkout (or clear its POSIX ACL with setfacl -b), then ${retryClear}.`,
        });
      }
      if (hasSelinux) {
        throw new InventoryIssue({
          check: "directory-selinux",
          relativePath: relative,
          detail: `SELinux label on ${shown}`,
          remedy: `Move ${shown} outside the checkout (or clear its SELinux label), then ${retryClear}.`,
        });
      }
      const listedKeys = keys.map(displayToken).filter(Boolean).slice(0, 5).join(", ");
      throw new InventoryIssue({
        check: "directory-metadata",
        relativePath: relative,
        detail: listedKeys
          ? `unverified directory metadata (${listedKeys}) on ${shown}`
          : `unverified directory metadata on ${shown}`,
        remedy: `Move ${shown} outside the checkout, then ${retryClear}.`,
      });
    }
    if (typeflag === 53) dirIndex++;
    offset += 512 + dataBlocks;
  }
  const fallbackRelative = dirIndex < relativePaths.length ? relativePaths[dirIndex] : undefined;
  throw new InventoryIssue({
    check: "directory-metadata",
    ...(fallbackRelative === undefined ? {} : { relativePath: fallbackRelative }),
    detail:
      fallbackRelative !== undefined
        ? `unverified directory archive metadata for ${displayRelativePath(fallbackRelative)}`
        : "unexpected directory archive output",
    remedy: `${fallbackRelative !== undefined ? `Move ${displayRelativePath(fallbackRelative)} outside the checkout, then ` : ""}${retrySame}.`,
  });
}

export function formatDarwinSymlinkLinkFailure(input: {
  readonly cwd: string;
  readonly saved: string;
  readonly parent: string;
  readonly sources: readonly string[];
  readonly error: unknown;
  readonly missingTargets?: readonly string[];
  readonly saveIgnored?: boolean;
  readonly allowOrdinaryRetry?: boolean;
}) {
  const {
    cwd,
    saved,
    parent,
    sources,
    error,
    missingTargets,
    saveIgnored = true,
    allowOrdinaryRetry = true,
  } = input;
  // Darwin stderr and paths are always POSIX regardless of the host running unit tests.
  const posix = NodePath.posix;
  const stderrLines = errorStderrLines(error);
  const missingSet =
    missingTargets && missingTargets.length > 0 ? new Set(missingTargets) : undefined;
  const candidateSources = missingSet
    ? sources.filter((source) => missingSet.has(source))
    : sources;
  const candidates = candidateSources
    .flatMap((source) => [
      { key: source, needle: posix.join(parent, posix.basename(source)) },
      { key: source, needle: source },
    ])
    .sort((left, right) => right.needle.length - left.needle.length);
  const matched = matchUnambiguousStderrEntry(stderrLines, candidates, {
    preferSingleClause: true,
  });
  const failedSource =
    matched.key ??
    (sources.length === 1
      ? sources[0]
      : missingTargets?.length === 1
        ? missingTargets[0]
        : undefined);
  const failedRelative =
    failedSource !== undefined
      ? toRelativePosix(cwd, failedSource, posix)
      : toRelativePosix(saved, parent, posix) || ".";
  const fallbackSuffix =
    matched.suffix === undefined && stderrLines[0] !== undefined
      ? stderrDiagnosticClause(stderrLines[0])
      : matched.suffix;
  const finalReason = recognizedErrorReason(error, fallbackSuffix);
  const shown = displayRelativePath(failedRelative);
  const retrySame = retrySameRelease(saveIgnored);
  // An unknown reason has no step of its own.
  const code = errorErrnoCode(error) ?? findStderrReason(fallbackSuffix ?? "")?.[2] ?? "UNKNOWN";
  return new InventoryIssue({
    check: "symlink-hard-link",
    relativePath: failedRelative,
    detail: `could not hard-link symlink at ${shown} (${finalReason})`,
    remedy: entryRemedy(
      { code, cause: error },
      { relativePath: failedRelative },
      retrySame,
      allowOrdinaryRetry ? retryAfterClearing(saveIgnored) : retrySame,
    ),
    cause: error,
  });
}

export function formatDirectoryMetadataProbeFailure(input: {
  readonly probe: string;
  readonly pairs: ReadonlyArray<{ readonly source: string; readonly target: string }>;
  readonly relativePaths: readonly string[];
  readonly rawStderr?: string;
  readonly cause?: unknown;
  readonly saveIgnored?: boolean;
}) {
  const { probe, pairs, relativePaths, rawStderr, cause, saveIgnored = true } = input;
  const stderrLines = [
    ...(rawStderr
      ? rawStderr
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
      : []),
    ...errorStderrLines(cause),
  ];
  let matchedRelative: string | undefined;
  let matchedSuffix: string | undefined;
  if (probe === "directory metadata inspection") {
    const tarByEncodedPath = new Map<string, Set<string>>();
    for (let index = 0; index < pairs.length; index++) {
      const { source } = pairs[index]!;
      const relative = relativePaths[index]!;
      for (const encoded of ["." + gnuTarCQuote(source), "." + gnuTarControlQuote(source)]) {
        const matches = tarByEncodedPath.get(encoded) ?? new Set<string>();
        matches.add(relative);
        tarByEncodedPath.set(encoded, matches);
      }
    }
    for (const line of stderrLines) {
      const parsed = parseGnuTarStderrLine(line);
      if (!parsed) continue;
      const relatives = tarByEncodedPath.get(parsed.encodedPath);
      if (!relatives || relatives.size === 0) continue;
      if (relatives.size === 1) {
        matchedRelative = [...relatives][0];
      }
      matchedSuffix = parsed.suffix;
      break;
    }
  } else {
    const candidates = pairs
      .flatMap(({ source, target }, index) => {
        const relative = relativePaths[index]!;
        const needles =
          probe === "directory listing"
            ? new Set([target, source])
            : new Set(["./" + relative, relative, target, source]);
        return [...needles].map((needle) => ({ key: relative, needle }));
      })
      .sort((left, right) => right.needle.length - left.needle.length);
    const matched = matchUnambiguousStderrEntry(stderrLines, candidates, {
      preferSingleClause: probe === "directory listing",
    });
    matchedRelative = matched.key;
    matchedSuffix = matched.suffix;
  }
  const mentioned = matchedRelative ?? (relativePaths.length === 1 ? relativePaths[0] : undefined);
  const diagnosticClause =
    matchedSuffix !== undefined
      ? matchedSuffix
      : stderrLines[0] !== undefined
        ? ((probe === "directory metadata inspection"
            ? parseGnuTarStderrLine(stderrLines[0])?.suffix
            : undefined) ?? stderrDiagnosticClause(stderrLines[0]))
        : undefined;
  const reason = recognizedErrorReason(cause, diagnosticClause);
  const location = mentioned !== undefined ? ` for ${displayRelativePath(mentioned)}` : "";
  const retrySame = retrySameRelease(saveIgnored);
  return new InventoryIssue({
    check: "directory-metadata-probe",
    ...(mentioned === undefined ? {} : { relativePath: mentioned }),
    detail: `${probe}${location} failed (${reason})`,
    remedy: `${mentioned !== undefined ? `Check permissions on ${displayRelativePath(mentioned)} or move it outside the checkout, then ` : ""}${retrySame}.`,
    ...(cause === undefined ? {} : { cause }),
  });
}

async function saveGroups(
  cwd: string,
  saved: string,
  groups: Map<string, BackupGroup>,
  links: typeof BackupLinks.Service,
  capture: BackupCapture,
  signal: AbortSignal,
  saveIgnored: boolean,
) {
  const limit = await links.limit(cwd, signal).catch((cause: unknown) => {
    throw new InventoryIssue({
      check: "hard-link-limit",
      detail: `the checkout's hard-link limit could not be read (${recognizedErrorReason(cause)})`,
      remedy: `Check that getconf LINK_MAX answers in the checkout, then ${retrySameRelease(saveIgnored)}.`,
      cause,
    });
  });
  const capacity = { limit, link: links.link };
  const ordered = [...groups.values()];
  let next = 0;
  // Groups start in order and each one that started finishes, so the earliest group that fails is
  // always among these, whichever fails soonest.
  const failures: Array<{ readonly position: number; readonly error: unknown }> = [];
  const worker = async () => {
    while (!failures.length && next < ordered.length) {
      const position = next++;
      try {
        signal.throwIfAborted();
        const bytes = await preserveGroup(
          cwd,
          saved,
          ordered[position]!,
          capacity,
          capture.copies,
          signal,
        );
        capture.allocatedBytes += bytes;
      } catch (error) {
        failures.push({ position, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ordered.length, 16) }, worker));
  // Copies are recorded as they are made. Whatever checks or discards them stops at the first bad one.
  const positions = new Map(ordered.map(({ names }, position) => [names[0], position]));
  capture.copies.sort(
    (left, right) => positions.get(left.names[0])! - positions.get(right.names[0])!,
  );
  const [earliest] = failures.sort((left, right) => left.position - right.position);
  if (earliest) throw earliest.error;
}

async function verifySavedDirectories(
  platform: NodeJS.Platform,
  cwd: string,
  saved: string,
  pairs: ReadonlyArray<{ source: string; target: string }>,
  signal: AbortSignal,
  saveIgnored = true,
) {
  if (pairs.length === 0 || platform === "win32") return;
  const options = { signal, timeout: 30_000 };
  const relativePaths = pairs.map(({ source }) => toRelativePosix(cwd, source));
  const retryClear = retryAfterClearing(saveIgnored);
  const retrySame = retrySameRelease(saveIgnored);
  const probeIssue = (probe: string, rawStderr?: string, cause?: unknown) =>
    formatDirectoryMetadataProbeFailure({
      probe,
      pairs,
      relativePaths,
      ...(rawStderr === undefined ? {} : { rawStderr }),
      ...(cause === undefined ? {} : { cause }),
      saveIgnored,
    });
  // Each mismatch names itself and a failed probe keeps its own error, so a kept checkout can be diagnosed.
  const verify = async () => {
    if (platform === "darwin") {
      // -f keeps source/backup pairs in argument order. -b escapes embedded newlines in names.
      const paths = pairs.flatMap(({ source, target }) => [source, target]);
      const { stdout, stderr } = await runFile("/bin/ls", ["-ldfnObe@", ...paths], options).catch(
        (cause: unknown) => {
          throw probeIssue("directory listing", undefined, cause);
        },
      );
      if (stderr) throw probeIssue("directory listing", stderr.trimEnd());
      const stamped = parseDarwinDirectoryListing(stdout, relativePaths, saveIgnored);
      if (!stamped.length) return;
      // macOS can give both new directories a provenance attribute. Compare all bytes at
      // identical relative names. A different stamp, an extra attribute or an ACL keeps the tree.
      const readValues = (directory: string, targets: readonly string[]) =>
        runFile("/usr/bin/xattr", ["-px", "com.apple.provenance", ...targets], {
          ...options,
          cwd: directory,
          encoding: "buffer",
        });
      const [original, backup] = await allCompleted([
        readValues(cwd, stamped),
        readValues(saved, stamped),
      ]).catch((cause: unknown) => {
        throw probeIssue("directory provenance read", undefined, cause);
      });
      if (original.stderr.length || backup.stderr.length) {
        const readErrors = Buffer.concat([original.stderr, backup.stderr]).toString().trimEnd();
        throw probeIssue("directory provenance read", readErrors || "unexpected tool output");
      }
      if (!original.stdout.equals(backup.stdout)) {
        let mismatched = stamped[0]!.slice(2);
        if (stamped.length > 1) {
          for (const target of stamped) {
            const [origSingle, backupSingle] = await Promise.all([
              readValues(cwd, [target]),
              readValues(saved, [target]),
            ]).catch(() => [null, null] as const);
            if (!origSingle || !backupSingle || !origSingle.stdout.equals(backupSingle.stdout)) {
              mismatched = target.slice(2);
              break;
            }
          }
        }
        const shown = displayRelativePath(mismatched);
        throw new InventoryIssue({
          check: "directory-provenance",
          relativePath: mismatched,
          detail: `saved directory provenance differs at ${shown}`,
          remedy: `Move ${shown} outside the checkout (or recreate it inside this session), then ${retryClear}.`,
        });
      }
      return;
    }
    if (platform !== "linux") {
      throw new InventoryIssue({
        check: "unsupported-platform",
        detail: `unsupported platform ${platform}`,
        remedy: `${retrySame}.`,
      });
    }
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
        "--no-unquote",
        "--pax-option=delete=atime,delete=ctime,delete=mtime,delete=path",
        "-C",
        "/",
        ...directories.map((directory) => "." + directory),
      ],
      { ...options, encoding: "buffer", env: { ...process.env, TAR_OPTIONS: "" } },
    ).catch((cause: unknown) => {
      throw probeIssue("directory metadata inspection", undefined, cause);
    });
    if (stderr.length)
      throw probeIssue("directory metadata inspection", stderr.toString().trimEnd());
    parseLinuxPaxDirectoryArchive(stdout, relativePaths, saveIgnored);
  };
  await verify().catch((cause: unknown) => {
    throw new Error("Ignored directory metadata cannot be preserved", { cause });
  });
}

// Only unlink a staged name while the source still owns the same inode. Never recursively remove a backup.
const discardUnpublished = (cwd: string, savedFiles: string, relative = "."): Promise<void> =>
  namingEntry(relative, async (at) => {
    const source = NodePath.join(cwd, relative);
    const saved = NodePath.join(savedFiles, relative);
    if ((await NodeFSP.realpath(saved)) !== saved || (await NodeFSP.realpath(source)) !== source)
      throw checkError("Backup directory changed");
    const entries = await NodeFSP.readdir(saved, { withFileTypes: true });
    for (const entry of entries) {
      const name = NodePath.join(relative, entry.name);
      at(normalizeRelative(name));
      if (entry.name.includes("\uFFFD")) throw checkError("Uninspectable backup name");
      if (entry.isDirectory()) await discardUnpublished(cwd, savedFiles, name);
      else {
        const target = NodePath.join(savedFiles, name);
        await verifySavedPair(NodePath.join(cwd, name), target);
        await NodeFSP.unlink(target);
      }
    }
    at(normalizeRelative(relative));
    await NodeFSP.rmdir(saved);
  });

const setupCacheIssue = (
  error: unknown,
  saveIgnored: boolean,
  context: "capture" | "verification",
) => {
  const retrySame = retrySameRelease(saveIgnored);
  if (isTimedOut(error)) {
    return new InventoryIssue({
      check: "setup-cache-timeout",
      detail: "preserved setup cache verification timed out",
      remedy:
        context === "capture"
          ? `Check disk health or move large caches outside the checkout, then ${retrySame}.`
          : `Inspect the checkout and ${retrySame}.`,
      cause: error,
    });
  }
  const failingPath = failedEntry(error)?.relativePath;
  const reason = recognizedErrorReason(error);
  return new InventoryIssue({
    check: "setup-cache-verification",
    ...(failingPath === undefined ? {} : { relativePath: failingPath }),
    detail:
      failingPath !== undefined
        ? `preserved setup cache ${displayRelativePath(failingPath)} could not be verified (${reason})`
        : `preserved setup caches could not be verified (${reason})`,
    remedy:
      context === "capture"
        ? `Check the T3 home release directory and ${retrySame}.`
        : `Inspect the checkout and ${retrySame}.`,
    cause: error,
  });
};

const checkSavedCaches = Effect.fn("WorktreeRelease.checkSavedCaches")(function* <A>(
  saved: string,
  read: (signal: AbortSignal) => Promise<A>,
  options: { readonly saveIgnored: boolean; readonly context: "capture" | "verification" },
) {
  const timeout = yield* WorktreeBackupCacheTimeout;
  return yield* Effect.tryPromise({
    try: read,
    catch: releaseIoError("check preserved setup caches", saved),
  }).pipe(
    Effect.timeout(timeout),
    Effect.catchTags({
      WorktreeReleaseIoError: (error) =>
        Effect.fail(setupCacheIssue(error, options.saveIgnored, options.context)),
    }),
    Effect.catchIf(Cause.isTimeoutError, (timeoutError) =>
      Effect.fail(setupCacheIssue(timeoutError, options.saveIgnored, options.context)),
    ),
  );
});

type IdleBackup = {
  proof: SetupProof;
  caches: ReleaseRequest["savedSetupCaches"];
};

// Regular files are grouped across directory and batch boundaries before spending any links.
const inspectIgnored = Effect.fn("WorktreeRelease.inspectIgnored")(function* (
  cwd: string,
  savedFiles: string,
  status: string,
  operation?: BackupCapture | "verify-original",
  idle?: IdleBackup,
  copies?: readonly SavedCopy[],
  saveIgnored = true,
) {
  const capture = typeof operation === "object" ? operation : undefined;
  const platform = yield* HostProcess.Platform;
  const maxEntries = yield* WorktreeBackupInventoryLimit;
  const batchTimeout = yield* WorktreeBackupBatchTimeout;
  const inventoryTimeout = yield* WorktreeBackupInventoryTimeout;
  const retryClear = retryAfterClearing(saveIgnored);
  const retrySame = retrySameRelease(saveIgnored);
  const inventoryOperation: BackupOperation = capture ? "inventory" : "verification";
  // What the overall time limit interrupts. Only the inventory works on one batch at a time, so
  // only it can say which entry it was near.
  let progress: { operation: BackupOperation; step: string; near?: string } = {
    operation: inventoryOperation,
    step: "ignored file inventory",
  };
  const failIssue = (issue: InventoryIssue, op: BackupOperation = inventoryOperation) => {
    const wrapped =
      capture || copies
        ? new BackupError({ operation: op, cause: issue })
        : releaseIoError("save ignored files", savedFiles)(issue);
    return annotateRefusalSpan(op, issue).pipe(Effect.andThen(Effect.fail(wrapped)));
  };
  return yield* Effect.gen(function* () {
    const saved = yield* existingWorkspacePath(savedFiles).pipe(
      Effect.catchTags({
        WorkspaceLeasePathError: (error) =>
          failIssue(
            new InventoryIssue({
              check: "backup-directory-unavailable",
              detail: `backup directory could not be inspected (${recognizedErrorReason(error.cause)})`,
              remedy: `Ensure the T3 home release directory is accessible and ${retrySame}.`,
              cause: error,
            }),
          ),
      }),
    );
    if (saved !== savedFiles) {
      return yield* failIssue(
        new InventoryIssue({
          check: "backup-directory-redirected",
          detail: "backup directory path is redirected",
          remedy: `Ensure the T3 home release directory is a real directory without symlinks and ${retrySame}.`,
        }),
      );
    }
    if (saved === cwd || saved.startsWith(cwd + NodePath.sep)) {
      return yield* failIssue(
        new InventoryIssue({
          check: "backup-directory-inside-checkout",
          detail: "backup directory lies inside the checkout",
          remedy: `Use a T3 home outside the checkout directory and ${retrySame}.`,
        }),
      );
    }
    const pending: string[] = [];
    const groups = new Map<string, BackupGroup>();
    const symlinkInodes = new Set<string>();
    const deferredSymlinks: Array<{
      readonly relative: string;
      readonly source: string;
      readonly target: string;
      readonly targetParent: string;
      readonly inode: string;
      readonly stat: NodeFS.BigIntStats;
    }> = [];
    const independent = new Set(copies?.flatMap((copy) => copy.names));
    for (const record of status.split("\0").filter(Boolean)) {
      if (!record.startsWith("!! ")) continue;
      const name = record.slice(3).replace(/\/$/, "");
      if (name.includes("\uFFFD")) {
        return yield* failIssue(
          new InventoryIssue({
            check: "undecodable-path",
            relativePath: name,
            detail: `undecodable ignored path at ${displayRelativePath(name)}`,
            remedy: `Rename or move ${displayRelativePath(name)} outside the checkout, then ${retryClear}.`,
          }),
        );
      }
      if (NodePath.isAbsolute(name)) {
        return yield* failIssue(
          new InventoryIssue({
            check: "absolute-ignored-path",
            detail: "Git reported an absolute ignored path",
            remedy: `Inspect git status --ignored in the checkout, then ${retrySame}.`,
          }),
        );
      }
      const parts = NodePath.sep === "/" ? name.split("/") : name.split(/[\\/]/);
      const gitIndex = parts.findIndex((part) => part.toLowerCase() === ".git");
      if (gitIndex !== -1) {
        const repoPath = parts.slice(0, gitIndex).join("/") || name;
        return yield* failIssue(nestedRepositoryIssue(repoPath, retryClear));
      }
      if (parts.some((part) => !part || part === "." || part === "..")) {
        const shown = displayRelativePath(name);
        return yield* failIssue(
          new InventoryIssue({
            check: "unsafe-path-segment",
            relativePath: name,
            detail: `unsafe path segment in ignored entry ${shown}`,
            remedy: `Inspect git status --ignored, move or rename ${shown} outside the checkout, then ${retryClear}.`,
          }),
        );
      }
      pending.push(name);
    }
    if (operation === "verify-original") {
      const caches = idle?.caches;
      if (idle && !pending.length && !caches?.roots.length) {
        return yield* failIssue(
          new InventoryIssue({
            check: "empty-idle-backup",
            detail: "idle setup backup has no ignored files or preserved caches to verify",
            remedy: `Inspect the checkout and ${retrySame}.`,
          }),
          "verification",
        );
      }
      if (idle && caches) {
        const matched = yield* checkSavedCaches(
          saved,
          (signal) => matchesSavedCaches(saved, idle.proof, caches, signal, maxEntries),
          { saveIgnored, context: "verification" },
        ).pipe(
          Effect.catchTags({
            WorktreeInventoryIssue: (issue) => failIssue(issue, "verification"),
          }),
        );
        if (!matched) {
          return yield* failIssue(
            new InventoryIssue({
              check: "setup-cache-mismatch",
              detail: "preserved setup caches no longer match their recorded digest",
              remedy: `Inspect the checkout and ${retrySame}.`,
            }),
            "verification",
          );
        }
      }
      // A whole captured root can disappear before Git removes its registration. Only compare
      // backup names here: a parent created to hold a nested cache also contains installed files in cwd.
      const parents = new Map<string, Set<string>>([[saved, new Set()]]);
      for (const name of [...pending, ...(caches?.roots ?? [])]) {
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
        const relativeParent = toRelativePosix(saved, parent) || ".";
        const resolvedParent = yield* existingWorkspacePath(parent).pipe(
          Effect.catchTags({
            WorkspaceLeasePathError: (error) =>
              failIssue(
                new InventoryIssue({
                  check: "backup-parent-unavailable",
                  relativePath: relativeParent,
                  detail: `saved backup parent directory ${displayRelativePath(relativeParent)} could not be inspected (${recognizedErrorReason(error.cause)})`,
                  remedy: `Check the T3 home release directory and ${retrySame}.`,
                  cause: error,
                }),
                "verification",
              ),
          }),
        );
        if (resolvedParent !== parent) {
          return yield* failIssue(
            new InventoryIssue({
              check: "backup-parent-redirected",
              relativePath: relativeParent,
              detail: `saved backup parent directory ${displayRelativePath(relativeParent)} is redirected`,
              remedy: `Check the T3 home release directory and ${retrySame}.`,
            }),
            "verification",
          );
        }
        const actual = yield* Effect.tryPromise({
          try: () => NodeFSP.readdir(parent),
          catch: (cause) =>
            new InventoryIssue({
              check: "backup-directory-read",
              relativePath: relativeParent,
              detail: `could not read saved backup directory ${displayRelativePath(relativeParent)} (${recognizedErrorReason(cause)})`,
              remedy: `Check the T3 home release directory and ${retrySame}.`,
              cause,
            }),
        }).pipe(
          Effect.catchTags({
            WorktreeInventoryIssue: (issue) => failIssue(issue, "verification"),
          }),
        );
        if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) {
          const actualSet = new Set(actual);
          const diffName =
            actual.find((name) => !expected.has(name)) ??
            [...expected].find((name) => !actualSet.has(name));
          const diffPath =
            diffName === undefined
              ? relativeParent
              : relativeParent === "."
                ? diffName
                : `${relativeParent}/${diffName}`;
          return yield* failIssue(
            new InventoryIssue({
              check: "backup-directory-entries",
              relativePath: diffPath,
              detail: `saved backup directory ${displayRelativePath(relativeParent)} no longer matches the checkout's ignored entries (${displayRelativePath(diffPath)})`,
              remedy: `Stop writers and ${retrySame}.`,
            }),
            "verification",
          );
        }
      }
    }
    const stepOn =
      (onSavedCopy: boolean) =>
      async <A>(action: string, relative: string, run: () => Promise<A>): Promise<A> => {
        try {
          return await run();
        } catch (cause) {
          if (isInventoryIssue(cause)) throw cause;
          throw new InventoryIssue({
            check: "filesystem-error",
            relativePath: relative,
            detail: `could not ${action} ${displayRelativePath(relative)} (${recognizedErrorReason(cause)})`,
            remedy: entryRemedy(
              cause,
              { relativePath: relative, onSavedCopy },
              retrySame,
              retrySame,
            ),
            cause,
          });
        }
      };
    const checkoutStep = stepOn(false);
    const savedStep = stepOn(true);
    const budget = createEntryBudget(maxEntries);
    if (budget.seed(pending.length)) {
      return yield* failIssue(
        new InventoryIssue({
          check: "entry-limit",
          detail: `ignored file inventory exceeded the ${maxEntries.toLocaleString("en-US")}-entry limit`,
          remedy: `Move or remove large regenerable directories (such as build caches or node_modules) outside the checkout, then ${retryClear}.`,
        }),
      );
    }
    while (pending.length) {
      const batch = pending.splice(-64);
      const batchSample = normalizeRelative(batch[0] ?? "") || ".";
      progress.near = batchSample;
      const results = yield* Effect.tryPromise({
        try: (signal) => {
          const work = allCompleted(
            batch.map(async (name) => {
              const relative = normalizeRelative(name);
              const shown = displayRelativePath(relative);
              const source = NodePath.join(cwd, name);
              const target = NodePath.join(saved, name);
              const sourceParent = NodePath.dirname(source);
              const targetParent = NodePath.dirname(target);
              if (
                (await checkoutStep("resolve parent directory of", relative, () =>
                  NodeFSP.realpath(sourceParent),
                )) !== sourceParent
              ) {
                throw new InventoryIssue({
                  check: "redirected-source-parent",
                  relativePath: relative,
                  detail: `parent directory of ${shown} is symlinked or changed during inspection`,
                  remedy: `Stop writers or replace symlinked parent directories for ${shown}, then ${retrySame}.`,
                });
              }
              if (capture) {
                signal.throwIfAborted();
                await savedStep("create backup parent directory for", relative, () =>
                  makePrivateFolder(targetParent),
                );
              }
              if (
                (await savedStep("resolve saved parent directory for", relative, () =>
                  NodeFSP.realpath(targetParent),
                )) !== targetParent
              ) {
                throw new InventoryIssue({
                  check: "redirected-backup-parent",
                  relativePath: relative,
                  detail: `saved backup parent directory for ${shown} changed or is redirected`,
                  remedy: `Check the T3 home release directory and ${retrySame}.`,
                });
              }
              const original = await checkoutStep("inspect", relative, () =>
                NodeFSP.lstat(source, { bigint: true }),
              );
              if (original.isDirectory()) {
                if (capture) {
                  signal.throwIfAborted();
                  await savedStep("create backup directory for", relative, () =>
                    makePrivateFolder(target),
                  );
                }
                const realTarget = await savedStep("verify saved directory for", relative, () =>
                  NodeFSP.realpath(target),
                );
                const savedTargetStat = await savedStep(
                  "inspect saved directory for",
                  relative,
                  () => NodeFSP.lstat(target),
                );
                if (realTarget !== target || !savedTargetStat.isDirectory()) {
                  throw new InventoryIssue({
                    check: "missing-saved-directory",
                    relativePath: relative,
                    detail: `saved backup directory for ${shown} is missing or redirected`,
                    remedy: `Check permissions and free space in the T3 home release directory and ${retrySame}.`,
                  });
                }
                const children = await checkoutStep("read directory", relative, () =>
                  NodeFSP.readdir(source),
                );
                if (operation === "verify-original") {
                  const savedChildren = new Set(
                    await savedStep("read saved directory for", relative, () =>
                      NodeFSP.readdir(target),
                    ),
                  );
                  if (
                    children.length !== savedChildren.size ||
                    children.some((childName) => !savedChildren.has(childName))
                  ) {
                    throw new InventoryIssue({
                      check: "directory-entries-changed",
                      relativePath: relative,
                      detail: `directory ${shown} no longer matches its saved files`,
                      remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
                    });
                  }
                }
                return {
                  relative,
                  directory: { source, target, relative, stat: original },
                  children: children.map((child) => {
                    if (child.toLowerCase() === ".git") {
                      throw nestedRepositoryIssue(relative, retryClear);
                    }
                    if (child.includes("\uFFFD")) {
                      const childRelative = `${relative}/${child}`;
                      const shownChild = displayRelativePath(childRelative);
                      throw new InventoryIssue({
                        check: "undecodable-filename",
                        relativePath: childRelative,
                        detail: `undecodable filename at ${shownChild}`,
                        remedy: `Rename or move ${shownChild} outside the checkout, then ${retryClear}.`,
                      });
                    }
                    return NodePath.join(name, child);
                  }),
                };
              }
              if (!original.isFile() && !original.isSymbolicLink()) {
                const kind = specialFileKind(original);
                throw new InventoryIssue({
                  check: "special-file",
                  relativePath: relative,
                  detail: `special file (${kind}) at ${shown}`,
                  remedy: `Stop any process using ${shown}, move or remove it outside the checkout, then ${retryClear}.`,
                });
              }
              if (capture && original.isFile())
                return { relative, file: inodeKey(original), children: [] as string[] };
              if (capture && original.isSymbolicLink()) {
                const symlink = {
                  relative,
                  source,
                  target,
                  targetParent,
                  inode: inodeKey(original),
                  stat: original,
                };
                return { relative, symlink, children: [] as string[] };
              }
              if (independent.delete(relative)) return { relative, children: [] as string[] };
              await verifySavedPair(source, target).catch((cause: unknown) => {
                throw new InventoryIssue({
                  check: "saved-link-verification",
                  relativePath: relative,
                  detail: `saved link verification failed for ${shown} (${recognizedErrorReason(cause)})`,
                  remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
                  cause,
                });
              });
              return { relative, children: [] as string[] };
            }),
          ).then(async (entries) => {
            const directories = entries.flatMap(({ directory }) => directory ?? []);
            await verifySavedDirectories(platform, cwd, saved, directories, signal, saveIgnored);
            if (platform !== "win32") {
              await allCompleted(
                directories.map(async ({ source, target, relative, stat }) => {
                  const shown = displayRelativePath(relative);
                  const mode = Number(stat.mode & 0o7777n);
                  if (capture && (mode & 0o7700) === 0o700) {
                    signal.throwIfAborted();
                    await savedStep("set backup directory permissions for", relative, () =>
                      NodeFSP.chmod(target, mode),
                    );
                  }
                  const [current, savedStat] = await allCompleted([
                    checkoutStep("re-inspect directory", relative, () =>
                      NodeFSP.lstat(source, { bigint: true }),
                    ),
                    savedStep("re-inspect saved directory for", relative, () =>
                      NodeFSP.lstat(target, { bigint: true }),
                    ),
                  ]);
                  if (!sameSetupFile(current, stat)) {
                    throw new InventoryIssue({
                      check: "directory-changed",
                      relativePath: relative,
                      detail: `directory ${shown} changed during inspection`,
                      remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
                    });
                  }
                  if (!savedStat.isDirectory()) {
                    throw new InventoryIssue({
                      check: "backup-directory-type",
                      relativePath: relative,
                      detail: `saved backup entry for ${shown} is not a directory`,
                      remedy: `Check for concurrent modifications to the backup directory and ${retrySame}.`,
                    });
                  }
                  if (current.mode !== savedStat.mode) {
                    const actualMode = octalMode(Number(current.mode & 0o7777n));
                    const backupMode = octalMode(Number(savedStat.mode & 0o7777n));
                    throw new InventoryIssue({
                      check: "directory-permissions",
                      relativePath: relative,
                      detail: `directory permissions ${actualMode} on ${shown} could not be preserved (backup has ${backupMode})`,
                      remedy: `Set standard owner-accessible permissions without special bits (for example mode 0755 via chmod) or move ${shown} outside the checkout, then ${retryClear}.`,
                    });
                  }
                  if (current.uid !== savedStat.uid || current.gid !== savedStat.gid) {
                    const owner = `${savedStat.uid}:${savedStat.gid}`;
                    const currentOwner = `${current.uid}:${current.gid}`;
                    throw new InventoryIssue({
                      check: "directory-owner",
                      relativePath: relative,
                      detail: `directory owner ${currentOwner} on ${shown} differs from backup owner ${owner}`,
                      remedy: ownerRemedy(shown, { owner, currentOwner }, retryClear),
                    });
                  }
                }),
              );
            }
            return entries;
          });
          if (capture)
            capture.pending = work.then(
              () => undefined,
              () => undefined,
            );
          return work;
        },
        catch: (cause) => {
          if (!capture && !copies) return releaseIoError("save ignored files", saved)(cause);
          return new BackupError({
            operation: inventoryOperation,
            cause:
              findInventoryIssue(cause) ??
              new InventoryIssue({
                check: "inventory-error",
                detail: recognizedErrorReason(cause),
                remedy: `Move any nested repositories or special files outside the checkout, check permissions, then ${retrySame}.`,
                cause,
              }),
          });
        },
      }).pipe(
        Effect.timeout(batchTimeout),
        Effect.catchIf(Cause.isTimeoutError, (timeoutError) => {
          const shown = displayRelativePath(batchSample);
          return failIssue(
            new InventoryIssue({
              check: "inventory-batch-timeout",
              relativePath: batchSample,
              detail: `timed out inspecting ignored entries near ${shown}`,
              remedy: `Check for slow mounts, hung processes, or very large ignored directories near ${shown}, then ${retrySame}.`,
              cause: timeoutError,
            }),
          );
        }),
        Effect.tapError((error) => {
          const issue = findInventoryIssue(error);
          return issue ? annotateRefusalSpan(inventoryOperation, issue) : Effect.void;
        }),
      );
      // Entries finish in any order. Listing them in the batch's order makes a refusal name the
      // same one on every retry.
      for (const { relative, file, symlink, children } of results) {
        if (file !== undefined) {
          const group = groups.get(file);
          if (group) group.names.push(relative);
          else groups.set(file, { inode: file, names: [relative] });
        }
        if (symlink) {
          if (capture && !symlinkInodes.has(symlink.inode)) {
            symlinkInodes.add(symlink.inode);
            capture.allocatedBytes += Number(symlink.stat.blocks * 512n);
          }
          deferredSymlinks.push(symlink);
        }
        if (budget.add(children.length)) {
          const shown = displayRelativePath(relative || ".");
          return yield* failIssue(
            new InventoryIssue({
              check: "entry-limit",
              relativePath: relative || ".",
              detail: `ignored file inventory exceeded the ${maxEntries.toLocaleString("en-US")}-entry limit while inspecting ${shown}`,
              remedy: `Move or remove large regenerable directories (such as build caches or node_modules) outside the checkout, then ${retryClear}.`,
            }),
          );
        }
        for (const child of children) pending.push(child);
      }
    }
    // Capture regular files before linking symlinks: setup-proof hashes regular files without ctimeNs,
    // whereas setup symlinks seal ctimeNs, so a limit/capture failure leaves setup proofs valid for retry.
    const links = capture ? yield* BackupLinks : undefined;
    if (capture && groups.size && links) {
      progress = { operation: "capture", step: "saving ignored files" };
      yield* Effect.tryPromise({
        try: (signal) => {
          const work = saveGroups(cwd, saved, groups, links, capture, signal, saveIgnored);
          capture.pending = work.then(
            () => undefined,
            () => undefined,
          );
          return work;
        },
        catch: (cause) =>
          findInventoryIssue(cause) ?? savedFileIssue("capture", cause, saveIgnored),
      }).pipe(Effect.catch((issue) => failIssue(issue, "capture")));
    }
    if (capture && deferredSymlinks.length && links) {
      const lstat = links.lstat ?? NodeFSP.lstat;
      // Link nested symlinks before top-level setup links (such as .env) so a first-batch failure leaves them untouched.
      deferredSymlinks.sort(
        (left, right) => right.relative.split("/").length - left.relative.split("/").length,
      );
      const linkedSymlinkInodes = new Set<string>();
      let linkedAnySymlink = false;
      const runSymlinkBatch = (
        batchSample: string,
        run: (signal: AbortSignal) => Promise<void>,
      ) => {
        progress = { operation: "inventory", step: "linking symlinks", near: batchSample };
        return Effect.tryPromise({
          try: (signal) => {
            const work = run(signal);
            capture.pending = work.then(
              () => undefined,
              () => undefined,
            );
            return work;
          },
          catch: (cause) =>
            findInventoryIssue(cause) ??
            new InventoryIssue({
              check: "symlink-hard-link",
              relativePath: batchSample,
              detail: `could not hard-link symlink at ${displayRelativePath(batchSample)} (${recognizedErrorReason(cause)})`,
              remedy: `Move ${displayRelativePath(batchSample)} outside the checkout, check permissions, then ${linkedAnySymlink ? retrySame : retryClear}.`,
              cause,
            }),
        }).pipe(
          Effect.timeout(batchTimeout),
          Effect.catchIf(Cause.isTimeoutError, (timeoutError) => {
            const shown = displayRelativePath(batchSample);
            return Effect.fail(
              new InventoryIssue({
                check: "inventory-batch-timeout",
                relativePath: batchSample,
                detail: `timed out linking symlinks near ${shown}`,
                remedy: `Check for slow mounts or hung processes near ${shown}, then ${retrySame}.`,
                cause: timeoutError,
              }),
            );
          }),
          Effect.catch((issue) => failIssue(issue)),
        );
      };
      const sameAliasSymlink = (current: NodeFS.BigIntStats, original: NodeFS.BigIntStats) =>
        current.isSymbolicLink() &&
        current.dev === original.dev &&
        current.ino === original.ino &&
        current.birthtimeNs === original.birthtimeNs &&
        current.mtimeNs === original.mtimeNs &&
        current.mode === original.mode &&
        current.uid === original.uid &&
        current.gid === original.gid &&
        current.size === original.size &&
        current.ctimeNs >= original.ctimeNs;
      const assertUnchangedSymlink = async (
        entry: (typeof deferredSymlinks)[number],
        signal: AbortSignal,
      ) => {
        signal.throwIfAborted();
        const current = await checkoutStep("re-inspect symlink", entry.relative, () =>
          lstat(entry.source, { bigint: true }),
        );
        signal.throwIfAborted();
        const valid = linkedSymlinkInodes.has(entry.inode)
          ? sameAliasSymlink(current, entry.stat)
          : current.isSymbolicLink() && sameSetupFile(current, entry.stat);
        if (!valid) {
          const shown = displayRelativePath(entry.relative);
          throw new InventoryIssue({
            check: "symlink-changed",
            relativePath: entry.relative,
            detail: `symlink ${shown} changed during inspection`,
            remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
          });
        }
      };
      if (platform === "darwin") {
        // Darwin's link(2) follows the source symlink. ln -P links the inode and accepts siblings in one call.
        const byParent = new Map<string, Array<(typeof deferredSymlinks)[number]>>();
        for (const entry of deferredSymlinks) {
          const siblings = byParent.get(entry.targetParent) ?? [];
          siblings.push(entry);
          byParent.set(entry.targetParent, siblings);
        }
        for (const [parent, allEntries] of byParent) {
          for (let index = 0; index < allEntries.length; index += 64) {
            const entries = allEntries.slice(index, index + 64);
            const sources = entries.map((entry) => entry.source);
            const hadPriorLinks = linkedAnySymlink;
            yield* runSymlinkBatch(entries[0]!.relative, async (signal) => {
              await allCompleted(entries.map((entry) => assertUnchangedSymlink(entry, signal)));
              signal.throwIfAborted();
              try {
                await runFile("/bin/ln", ["-P", ...sources, parent], { signal, timeout: 30_000 });
              } catch (error) {
                const missingTargets: string[] = [];
                let createdAnyTarget = false;
                if (sources.length > 1) {
                  for (const source of sources) {
                    const target = NodePath.join(parent, NodePath.basename(source));
                    const exists = await NodeFSP.lstat(target).then(
                      () => true,
                      () => false,
                    );
                    if (exists) createdAnyTarget = true;
                    else missingTargets.push(source);
                  }
                }
                if (createdAnyTarget) linkedAnySymlink = true;
                throw formatDarwinSymlinkLinkFailure({
                  cwd,
                  saved,
                  parent,
                  sources,
                  error,
                  missingTargets,
                  saveIgnored,
                  allowOrdinaryRetry: !hadPriorLinks && !createdAnyTarget,
                });
              }
              linkedAnySymlink = true;
              for (const entry of entries) linkedSymlinkInodes.add(entry.inode);
              await allCompleted(
                entries.map((entry) => {
                  signal.throwIfAborted();
                  return verifySavedPair(entry.source, entry.target).catch((cause: unknown) => {
                    const shown = displayRelativePath(entry.relative);
                    throw new InventoryIssue({
                      check: "saved-link-verification",
                      relativePath: entry.relative,
                      detail: `saved symlink verification failed for ${shown} (${recognizedErrorReason(cause)})`,
                      remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
                      cause,
                    });
                  });
                }),
              );
            });
          }
        }
      } else {
        for (let index = 0; index < deferredSymlinks.length; index += 64) {
          const entries = deferredSymlinks.slice(index, index + 64);
          yield* runSymlinkBatch(entries[0]!.relative, async (signal) => {
            // Verify every entry in the batch before linking any alias so sibling hard links do not skew ctimeNs.
            await allCompleted(entries.map((entry) => assertUnchangedSymlink(entry, signal)));
            signal.throwIfAborted();
            for (const entry of entries) linkedSymlinkInodes.add(entry.inode);
            await allCompleted(
              entries.map(async (entry) => {
                signal.throwIfAborted();
                const shown = displayRelativePath(entry.relative);
                await checkoutStep("hard-link symlink", entry.relative, () => {
                  signal.throwIfAborted();
                  return links.link(entry.source, entry.target);
                });
                linkedAnySymlink = true;
                signal.throwIfAborted();
                await verifySavedPair(entry.source, entry.target).catch((cause: unknown) => {
                  throw new InventoryIssue({
                    check: "saved-link-verification",
                    relativePath: entry.relative,
                    detail: `saved link verification failed for ${shown} (${recognizedErrorReason(cause)})`,
                    remedy: `Stop writers modifying ${shown} and ${retrySame}.`,
                    cause,
                  });
                });
              }),
            );
          });
        }
      }
    }
    const retained = capture?.copies ?? copies;
    if (retained?.length) {
      const live = (name: string) =>
        !idle?.caches?.roots.some((root) => name.startsWith(root + "/"));
      const missing = [...independent].find(live);
      if (missing !== undefined) {
        const shown = displayRelativePath(missing);
        return yield* failIssue(
          new InventoryIssue({
            check: "missing-independent-copy",
            relativePath: missing,
            detail: `independently copied ignored file ${shown} is missing from the checkout`,
            remedy: `Stop writers and ${retrySame}.`,
          }),
          "verification",
        );
      }
      progress = { operation: "verification", step: "checking independent copies" };
      yield* Effect.tryPromise({
        try: (signal) => verifyCopies(cwd, saved, retained, signal, live),
        catch: (cause) => savedFileIssue("verification", cause, saveIgnored),
      }).pipe(Effect.catch((issue) => failIssue(issue, "verification")));
    }
  }).pipe(
    Effect.timeout(inventoryTimeout),
    Effect.catchIf(Cause.isTimeoutError, (timeoutError) => {
      const { operation: op, step, near } = progress;
      return failIssue(
        new InventoryIssue({
          check: "inventory-timeout",
          ...(near === undefined ? {} : { relativePath: near }),
          detail: `${step} timed out${near === undefined ? "" : ` near ${displayRelativePath(near)}`}`,
          remedy: `Move large regenerable directories outside the checkout or check disk health, then ${retrySame}.`,
          cause: timeoutError,
        }),
        op,
      );
    }),
  );
});

// Observe one SQLite snapshot, including archived threads. Resolve repeated bindings only once.
const decodeReleaseMemberLineage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadLineage),
);

// Settling a settled thread again keeps its date and its reason.
const settleAgain = "Un-settle it, settle it as finished";
const cutOffAdvice: Readonly<Record<string, string>> = {
  open: "is not settled. Settle it",
  early: `was settled before that. ${settleAgain}`,
  parked: `is parked, so it runs again. ${settleAgain}`,
};

/** Why the server would keep the checkout for a member's cut-off run until someone acts, or null. */
const cutOffHold = (row: Record<string, unknown>) => {
  const linked = row.linkedOwner === 1;
  if (row.cutOff === null || (row.settlement === "after" && !linked)) return null;
  const ended = `The last run of thread ${String(row.threadId)} ended ${String(row.cutOff)}, and the`;
  return linked
    ? `${ended} environment that started the thread confirms only a completed run. Send a follow-up from the thread that started it, let that run complete, then release the checkout again.`
    : `${ended} thread ${cutOffAdvice[String(row.settlement)]}, then release the checkout again.`;
};

const observeFamily = Effect.fn("WorktreeRelease.observeFamily")(function* (
  database: string,
  cwd: string,
  threadId: string,
  runId: string,
  branch: string,
) {
  const hold = (detail: string) =>
    new GitCommandError({
      operation: "WorktreeRelease.observeFamily",
      command: "release-worktree",
      cwd,
      detail,
    });
  const { rows, nativeSubagents } = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => new NodeSqlite.DatabaseSync(database, { readOnly: true }),
      catch: releaseIoError("open database", database),
    }),
    (db) =>
      Effect.gen(function* () {
        const paths = yield* Effect.try({
          try: () => {
            db.exec("BEGIN");
            return db
              .prepare(`
          SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS storedPath
          FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND storedPath IS NOT NULL
        `)
              .all();
          },
          catch: releaseIoError("read worktree paths", database),
        });
        const checked = yield* Effect.forEach(
          paths,
          ({ storedPath }) =>
            Effect.gen(function* () {
              if (typeof storedPath !== "string" || !NodePath.isAbsolute(storedPath))
                return yield* hold("Cannot verify a saved checkout path.");
              if (storedPath === cwd) return storedPath;
              if ((yield* observedCheckoutPath(storedPath)) !== cwd) return null;
              if ((yield* releaseReceiptPath(storedPath)) !== cwd)
                return yield* hold("A thread points to an alias of the checkout directory itself.");
              return storedPath;
            }).pipe(Effect.exit),
          { concurrency: 16 },
        );
        // Every path is checked before the first refusal in the list is reported, so a retry
        // gives the same one.
        const matches = yield* Effect.all(checked);
        const matchingPaths = yield* encodeCheckoutPaths(
          matches.filter((spelling) => spelling !== null),
        );
        const rows = yield* Effect.try({
          try: () =>
            db
              .prepare(`
        SELECT t.thread_id AS threadId, t.project_id AS projectId,
          json_extract(t.payload_json, '$.lineage') AS lineage,
          json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL AS linkedOwner,
          json_extract(t.payload_json, '$.branch') AS branch, latest.run_id AS runId,
          CASE WHEN latest.status IN ('failed','cancelled','interrupted') THEN latest.status END AS cutOff,
          CASE WHEN json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled' THEN 'open'
            WHEN json_extract(t.payload_json, '$.settledReason') IS 'parked' THEN 'parked'
            WHEN julianday(json_extract(t.payload_json, '$.settledAt')) >= julianday(latest.completed_at)
              THEN 'after' ELSE 'early' END AS settlement
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestration_v2_projection_runs latest ON latest.run_id = ${shellLatestRunIdSql("t")}
        WHERE t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.worktreePath') IN (SELECT value FROM json_each(?))
        ORDER BY t.thread_id
      `)
              .all(matchingPaths),
          catch: releaseIoError("read family threads", database),
        });
        const runlessIds = rows
          .filter((row) => row.runId === null && typeof row.threadId === "string")
          .map((row) => String(row.threadId));
        const nativeSubagents = new Map<string, ReadonlyArray<Record<string, unknown>>>();
        if (runlessIds.length > 0 && rows.length > 1) {
          const query = db.prepare(`
            SELECT thread_id AS threadId, run_id AS runId, origin, status, completed_at AS completedAt
            FROM orchestration_v2_projection_subagents
            WHERE child_thread_id = ?
            ORDER BY updated_at DESC, subagent_id DESC
          `);
          for (const childId of runlessIds) {
            const subagentRows = yield* Effect.try({
              try: () => query.all(childId),
              catch: releaseIoError("read family subagents", database),
            });
            nativeSubagents.set(childId, subagentRows);
          }
        }
        return { rows, nativeSubagents };
      }),
    (db) => Effect.sync(() => db.close()),
  );
  if (rows.length === 0)
    return yield* hold("No thread in this server owns the requested checkout.");
  const linkedOwner = rows.some((row) => row.linkedOwner === 1);
  const cutOff = rows.map(cutOffHold).find((detail) => detail !== null);
  if (rows.length === 1) {
    const sole = rows[0]!;
    if (sole.threadId !== threadId || sole.runId !== runId || sole.branch !== branch)
      return yield* hold("Only the current owner can release its checkout and run.");
    if (cutOff) return yield* hold(cutOff);
    return { family: undefined, linkedOwner };
  }
  const membersById = new Map(rows.map((row) => [row.threadId, row]));
  const inheritedRunIds = new Map<unknown, unknown>();
  // A native subagent started inside a runless native subagent records no run of its own:
  // it releases under the run its finished parent resolves to.
  const resolveRunId = Effect.fn("WorktreeRelease.resolveMemberRun")(function* (
    row: (typeof rows)[number],
    ancestors: ReadonlySet<unknown>,
  ): Effect.fn.Return<unknown, GitCommandError> {
    if (row.runId !== null) return row.runId;
    if (inheritedRunIds.has(row.threadId)) return inheritedRunIds.get(row.threadId);
    const lineage = yield* decodeReleaseMemberLineage(row.lineage).pipe(
      Effect.orElseSucceed(() => null),
    );
    const parent =
      lineage?.parentThreadId == null ? undefined : membersById.get(lineage.parentThreadId);
    const subagents =
      typeof row.threadId === "string" ? (nativeSubagents.get(row.threadId) ?? []) : [];
    const isFinishedNative = (entry: Record<string, unknown>) =>
      entry.origin === "provider_native" &&
      entry.threadId === lineage?.parentThreadId &&
      ((typeof entry.runId === "string" && entry.runId.length > 0) ||
        (entry.runId === null && parent?.runId === null)) &&
      ((typeof entry.status === "string" &&
        ["completed", "failed", "cancelled", "interrupted"].includes(entry.status)) ||
        (entry.status === "idle" &&
          typeof entry.completedAt === "string" &&
          entry.completedAt.length > 0));
    if (
      !lineage ||
      lineage.relationshipToParent !== "subagent" ||
      !parent ||
      ancestors.has(row.threadId) ||
      subagents.length === 0 ||
      !subagents.every(isFinishedNative)
    ) {
      return yield* hold("A thread sharing this checkout has no run to release.");
    }
    const runId =
      subagents[0]!.runId ?? (yield* resolveRunId(parent, new Set(ancestors).add(row.threadId)));
    inheritedRunIds.set(row.threadId, runId);
    return runId;
  });
  const resolvedRows = yield* Effect.forEach(rows, (row) =>
    resolveRunId(row, new Set()).pipe(Effect.map((runId) => ({ ...row, runId }))),
  );
  const family = yield* Effect.forEach(resolvedRows, (row) => decodeReleaseMemberRow(row));
  const owner = worktreeOwner(family.map((member) => ({ ...member, id: member.threadId })));
  if (
    !owner ||
    owner.id !== threadId ||
    owner.lineage.parentThreadId !== null ||
    owner.lineage.rootThreadId !== owner.id ||
    owner.runId !== runId ||
    family.some((member) => member.projectId !== owner.projectId) ||
    rows.some((row) => row.branch !== branch)
  ) {
    return yield* hold("Only the root of the exact checkout family can release its current run.");
  }
  if (cutOff) return yield* hold(cutOff);
  return { family, linkedOwner };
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
  if (isBackupError(error)) return error.message;
  const parts: string[] = [];
  const add = (text: unknown) => {
    const first = (Buffer.isBuffer(text) ? text.toString() : typeof text === "string" ? text : "")
      .split("\n")
      .map((value) => value.trim())
      .find(Boolean);
    const line = first && boundedLine(first);
    if (line && !parts.includes(line)) parts.push(line);
  };
  for (const current of causeChain(error)) {
    if (isInventoryIssue(current)) {
      add(current.detail);
      break;
    }
    if (current instanceof SyntaxError) {
      add("malformed JSON");
      break;
    }
    if (
      current instanceof Error &&
      !Cause.isUnknownError(current) &&
      !(isWorktreeReleaseIoError(current) && current.cause instanceof Error)
    )
      add(current.message);
    if ("stderr" in current) add(current.stderr);
  }
  return parts.slice(0, 4).join(": ") || "no error detail";
};

// A held checkout names what failed, so its owner can tell a slow disk from a changed file. A
// timed-out backup check also names the entry it had reached.
const failedCheckHold = (reason: string, check: string, error: unknown) => {
  if (!isTimedOut(error)) return `${reason} (${failureText(error)})`;
  return `${check} timed out${findInventoryIssue(error) ? ` (${failureText(error)})` : ""}`;
};

// A later cleanup cannot turn an unverified installation into an approved one.
const verifiedSetup = (
  request: Pick<ReleaseRequest, "requiresSetupProof" | "savedFiles" | "savedSetupExtras">,
) =>
  request.savedSetupExtras
    ? request.savedFiles !== undefined && !request.requiresSetupProof
    : request.requiresSetupProof === true && request.savedFiles === undefined;

const setupExtras = Effect.fn("WorktreeRelease.setupExtras")(function* (
  proof: SetupProof,
  cwd: string,
  status: string,
  allowAbsent: boolean,
) {
  const records = status.split("\0").filter(Boolean);
  if (records.some((record) => !record.startsWith("!! "))) return null;
  const setup = records.filter((record) => hasSetupOnlyStatus(proof, record));
  const additions = yield* Effect.tryPromise({
    try: (signal) =>
      inspectSetupProof(proof, cwd, setup.join("\0"), signal, allowAbsent ? "release" : undefined),
    catch: releaseIoError("inspect setup proof", cwd),
  }).pipe(Effect.timeout("10 minutes"));
  if (additions === null) return null;
  const owned = new Set(setup);
  // Git collapses these roots into the ignored node_modules entry.
  const caches = additions === "absent" ? [] : additions;
  const otherIgnored = records.filter((record) => !owned.has(record));
  return {
    records: [...otherIgnored, ...caches.map((name) => `!! ${name}/`)].join("\0"),
    hasOtherIgnored: otherIgnored.length > 0,
    caches,
    absent: additions === "absent",
  };
});

const setupAdditionsInside = (proof: SetupProof, extras: string) =>
  extras.split("\0").flatMap((record) => {
    const name = record.slice(3).replace(/\/$/, "");
    return Object.keys(proof.modules).some((root) => name.startsWith(root + "/")) ? [name] : [];
  });

// Only the queue writer may preserve diagnostics. Inspections verify the copy without creating it.
const saveWorktreeGcLog = Effect.fn("WorktreeRelease.saveGcLog")(function* (
  cwd: string,
  admin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = NodePath.join(admin, "gc.log");
  if (!(yield* fs.exists(file))) return;
  const common = yield* existingWorkspacePath(
    gitOutputLine(yield* readGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  const read = yield* readRegularMetadataFile(file, maxWorktreeMetadataBytes);
  if (read.kind === "ok" && NodePath.dirname(admin) === NodePath.join(common, "worktrees"))
    yield* Effect.tryPromise({
      try: () => preserveGcLog(common, read.bytes),
      catch: releaseIoError("save Git diagnostics", file),
    });
});

const captureSetupExtras = Effect.fn("WorktreeRelease.captureSetupExtras")(function* (
  cwd: string,
  admin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(NodePath.join(admin, setupProofName)))) return null;
  const registrations = yield* readGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const main = registrations.split("\0", 1)[0];
  if (!main?.startsWith("worktree ")) return null;
  const proof = yield* readCheckoutSetupProof(cwd, admin, main.slice("worktree ".length));
  return proof && !proof.inPlace
    ? yield* setupExtras(proof, cwd, yield* worktreeStatus(cwd), true)
    : null;
});

// Keep at most a batch or one larger file on disk. Bound path arguments for Windows as well.
function* trialBatches(files: readonly { name: string; bytes: number }[]) {
  let names: string[] = [];
  let bytes = 0;
  let argumentsLength = 0;
  for (const file of files) {
    const length = file.name.length + 3;
    if (names.length && (bytes + file.bytes > 8 * 1024 * 1024 || argumentsLength + length > 8192)) {
      yield { names, bytes };
      names = [];
      bytes = 0;
      argumentsLength = 0;
    }
    names.push(file.name);
    bytes += file.bytes;
    argumentsLength += length;
  }
  if (names.length) yield { names, bytes };
}

const checkSavedTree = Effect.fn("WorktreeRelease.checkSavedTree")(function* (
  cwd: string,
  head: string,
  common: string,
  operation: "verify" | "resume" | "retry" | "inspect" = "inspect",
  destination = cwd,
  checkDisk?: Effect.Success<typeof HostResources.makeWorkspaceDiskCheck>,
) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(NodePath.join(common, "objects", "info", "alternates")))
    return "This repository depends on another object store.";
  if (
    (yield* readGit(cwd, [
      "config",
      "--bool",
      "--default",
      "false",
      "--get",
      "core.sparseCheckout",
    ])).trim() !== "false"
  )
    return "Save a full checkout without sparse checkout rules.";
  const objects = yield* readGit(
    cwd,
    ["rev-list", "--objects", "--no-object-names", "--missing=print", head + "^{tree}"],
    { maxOutputBytes: 64 * 1024 * 1024 },
  );
  if (objects.includes("?")) return "The saved tree is incomplete on this machine.";
  const tree = yield* readGit(cwd, ["ls-tree", "-rlz", head], {
    maxOutputBytes: 64 * 1024 * 1024,
  });
  const files: Array<{ name: string; bytes: number }> = [];
  let indexBytes = 4096;
  for (const item of tree.split("\0")) {
    if (!item) continue;
    // Git writes an empty directory for a gitlink. releaseHold checks it for hidden data.
    const entry =
      /^(?:(?:100644|100755|120000) blob [0-9a-f]+ +(\d+)|160000 commit [0-9a-f]+ +-)\t/.exec(item);
    if (!entry || item.includes("\uFFFD")) return "This checkout contains an unsupported path.";
    const name = item.slice(item.indexOf("\t") + 1);
    const bytes = Math.ceil(Number(entry[1] ?? 0) / 4096) * 4096 + 4096;
    if (!Number.isSafeInteger(bytes)) return "The saved tree contains an unsupported file size.";
    indexBytes += Buffer.byteLength(name) + 128;
    files.push({ name, bytes });
  }
  if (!files.length) return "The saved tree has no tracked files.";
  const batches = operation === "verify" ? [...trialBatches(files)] : [];
  const parent = NodePath.dirname(destination);
  if (operation !== "inspect") {
    const disk = checkDisk ?? (yield* HostResources.makeWorkspaceDiskCheck);
    const full = operation === "resume";
    const bytes = full
      ? files.reduce((total, file) => total + file.bytes, 0)
      : batches.reduce((max, batch) => Math.max(max, batch.bytes), 0);
    const shortage = yield* disk(full ? [common] : [], full ? destination : parent, {
      operation: "restore",
      peakBytes: bytes + indexBytes,
      rollbackBytes: indexBytes,
    });
    if (shortage) {
      const detail = HostResources.describeDiskShortage(shortage);
      if (operation === "verify") return detail;
      return yield* new GitCommandError({
        operation: "WorktreeRelease.restoreSavedWork",
        command: "resume",
        cwd,
        detail,
        reason: "disk_full",
        freeBytes: shortage.freeBytes,
      });
    }
  }
  // When resuming, the project's index belongs to an unrelated branch.
  const dir =
    operation !== "inspect"
      ? yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".t3-verify-" })
      : null;
  const indexFile = dir ? NodePath.join(dir, "index") : undefined;
  if (indexFile) yield* readGit(cwd, ["read-tree", head], { indexFile });
  const attributes = yield* readGit(
    cwd,
    ["check-attr", "--cached", "-z", "--stdin", "filter", "working-tree-encoding"],
    {
      stdin: files.map((file) => file.name).join("\0") + "\0",
      maxOutputBytes: 64 * 1024 * 1024,
      ...(indexFile ? { indexFile } : {}),
    },
  );
  const values = attributes.split("\0");
  if (
    values.length !== files.length * 6 + 1 ||
    values.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset")
  )
    return "This checkout uses a content filter or a custom encoding.";
  if (operation !== "verify" || !dir || !indexFile) return null;
  // A successful status is not evidence that a partial clone can materialize its tree offline.
  const trial = NodePath.join(dir, "tree");
  for (const { names } of batches) {
    yield* fs.makeDirectory(trial);
    yield* readGit(cwd, ["checkout-index", "-z", "--stdin", "--prefix=" + trial + NodePath.sep], {
      indexFile,
      stdin: names.join("\0") + "\0",
    });
    // A fresh read-tree index has no stat cache. Only paths outside this batch may be absent.
    yield* readGit(cwd, ["--work-tree=" + trial, "update-index", "--ignore-missing", "--refresh"], {
      indexFile,
    });
    yield* readGit(
      cwd,
      [
        "--literal-pathspecs",
        "--work-tree=" + trial,
        "diff-files",
        "--no-ext-diff",
        "--no-textconv",
        "--quiet",
        "--",
        ...names,
      ],
      { indexFile },
    );
    yield* fs.remove(trial, { recursive: true });
  }
  return null;
}, Effect.scoped);

export const inspectQueueCheckout = Effect.fn("WorktreeRelease.inspectQueueCheckout")(function* (
  cwd: string,
  branch: string | null,
) {
  const identity = yield* gitFileIdentity(NodePath.join(cwd, ".git"));
  const binding = (yield* readGit(cwd, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]))
    .trim()
    .split(/\r?\n/);
  const head = binding[0];
  if (binding.length !== 2 || !head || !oid.test(head)) return null;
  if (branch === null) {
    return binding[1] === "HEAD" ? { identity, head } : null;
  }
  return binding[1] === "refs/heads/" + branch ? { identity, head } : null;
});

export const savedRefsHold = Effect.fn("WorktreeRelease.checkSavedRefs")(function* (
  request: ReleaseRequest,
  projectRoot: string,
) {
  const anchors = yield* releaseAnchors(request, (args) => readGit(projectRoot, args));
  if (typeof anchors === "string") return anchors;
  if (request.savedWork?.detached) return null;
  const branch = "refs/heads/" + request.branch;
  yield* readGit(projectRoot, ["check-ref-format", branch]);
  const actual = gitOutputLine(
    yield* readGit(projectRoot, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      branch,
    ]),
  );
  return actual === branch + "\0" + request.head + "\0"
    ? null
    : "The original branch moved or is missing. Its saved commit is still pinned.";
});

export const restoreSavedWork = Effect.fn("WorktreeRelease.restoreSavedWork")(function* (
  request: ReleaseRequest,
  projectRoot: string,
  retry: boolean,
  reserve: Effect.Effect<boolean, WorktreeOwnershipError>,
  checkDisk?: Effect.Success<typeof HostResources.makeWorkspaceDiskCheck>,
) {
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "WorktreeRelease.restoreSavedWork",
      command: "resume",
      cwd: projectRoot,
      detail,
    });
  const fs = yield* FileSystem.FileSystem;
  const cwd = request.worktreePath;
  const common = yield* existingWorkspacePath(
    gitOutputLine(
      yield* readGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ),
  );
  if (!request.savedWork || common !== request.savedWork.common || umaskHold(request))
    return yield* refuse("The repository or checkout permissions changed.");
  const occupied = yield* fs.exists(cwd);
  if (occupied && !retry) return yield* refuse("Another checkout occupies the saved path.");
  const retired = request.savedWork.detached ? null : retiredBranchRef(request);
  const marker =
    retired && request.savedWork.automatic && !occupied
      ? gitOutputLine(
          yield* readGit(projectRoot, [
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            retired,
          ]),
        )
      : "";
  if (retired && marker && marker !== retired + "\0" + request.head + "\0")
    return yield* refuse("The delivered branch recovery record changed.");
  if (
    marker &&
    typeof (yield* releaseAnchors(request, (args) => readGit(projectRoot, args))) === "string"
  )
    return yield* refuse("The saved commit is not pinned.");
  const hold =
    (marker ? null : yield* savedRefsHold(request, projectRoot)) ??
    (yield* releaseRepositoryHold(request, projectRoot, common)) ??
    (yield* checkSavedTree(
      projectRoot,
      request.head,
      common,
      occupied ? "retry" : "resume",
      cwd,
      checkDisk,
    ));
  if (hold) return yield* refuse(hold);
  if (!occupied) {
    if (!(yield* reserve)) return yield* refuse("The saved checkout changed. Refresh the queue.");
    if (retired && marker) {
      const branch = "refs/heads/" + request.branch;
      yield* readGit(projectRoot, ["check-ref-format", branch]);
      const occupiedBranch = (yield* readGit(projectRoot, [
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]))
        .split("\0")
        .includes("branch " + branch);
      if (occupiedBranch) return yield* refuse("Another checkout uses the retired branch.");
      yield* readGit(projectRoot, ["update-ref", "--no-deref", "--stdin"], {
        stdin: `verify ${request.durableRef} ${request.head}\ncreate ${branch} ${request.head}\ndelete ${retired} ${request.head}\n`,
      });
    }
    const moved = yield* savedRefsHold(request, projectRoot);
    if (moved) return yield* refuse(moved);
    yield* readGit(
      projectRoot,
      request.savedWork.detached
        ? [
            "-c",
            "submodule.recurse=false",
            "worktree",
            "add",
            "--quiet",
            "--detach",
            "--",
            cwd,
            request.head,
          ]
        : [
            "-c",
            "submodule.recurse=false",
            "worktree",
            "add",
            "--quiet",
            "--no-guess-remote",
            "--",
            cwd,
            request.branch,
          ],
    );
  }
  const live = yield* inspectQueueCheckout(cwd, request.savedWork.detached ? null : request.branch);
  if (
    !live ||
    live.head !== request.head ||
    !(yield* worktreeRegistration(cwd, projectRoot)) ||
    (yield* worktreeStatus(cwd)) !== "" ||
    (yield* savedRefsHold(request, projectRoot))
  )
    return yield* refuse(
      "The recreated checkout does not match its saved commit. The pin is intact.",
    );
}, HostResources.withWorkspaceDiskReservation);

// Writes each ref that is missing and verifies the rest, with the branch still at the saved head.
// Returns the refs it created, or null when one already points elsewhere.
const writeSavedRefs = Effect.fn("WorktreeRelease.writeSavedRefs")(function* (
  request: ReleaseRequest,
  refs: ReadonlyArray<readonly [ref: string, target: string]>,
) {
  const cwd = request.worktreePath;
  const commands = [
    request.savedWork?.detached
      ? `verify HEAD ${request.head}`
      : `verify refs/heads/${request.branch} ${request.head}`,
  ];
  const created: Array<readonly [ref: string, target: string]> = [];
  for (const [ref, expected] of refs) {
    const current = gitOutputLine(
      yield* readGit(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref]),
    );
    if (current && current !== ref + "\0" + expected + "\0") return null;
    if (!current) created.push([ref, expected]);
    commands.push(`${current ? "verify" : "create"} ${ref} ${expected}`);
  }
  yield* readGit(cwd, ["update-ref", "--no-deref", "--stdin"], {
    stdin: commands.join("\n") + "\n",
  });
  return created;
});

// Claim the checkout before any private backup or recovery pin. Two server homes sharing
// this repository must agree on the owner, even when their SQLite queues are independent.
const recordSavedWorkIntent = Effect.fn("WorktreeRelease.recordIntent")(function* (
  request: ReleaseRequest,
  home: string,
) {
  const { owner, claim } = savedWorkIntent(request, home);
  const blob = gitOutputLine(
    yield* readGit(request.worktreePath, ["hash-object", "-w", "--stdin"], { stdin: owner }),
  );
  if (!oid.test(blob)) return null;
  return yield* writeSavedRefs(request, [[claim, blob]]);
});

export const queueWorktreeRelease = Effect.fn("WorktreeRelease.queue")(function* (input: {
  stateDir: string;
  serverUmask?: number;
  dbPath?: string;
  threadId: string;
  runId: string;
  worktreePath: string;
  durableRef: string;
  alsoDurable?: readonly string[];
  saveIgnored?: boolean;
  family?: ReleaseRequest["family"];
  save?: {
    automatic?: boolean;
    detached?: boolean;
    runless?: boolean;
    projectRoot: string;
    projectId: NonNullable<ReleaseRequest["savedWork"]>["projectId"];
    generation: string;
    branch: string | null;
    head: string;
    identity: string;
  };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* releasePath(input.worktreePath);
  const identity = yield* gitFileIdentity(path.join(cwd, ".git"));
  yield* readGit(cwd, ["check-ref-format", input.durableRef]);
  const detachedSave = input.save?.detached === true;
  let branch: string;
  if (detachedSave) {
    const sym = yield* readGit(cwd, ["symbolic-ref", "-q", "HEAD"]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (sym) {
      return yield* new GitCommandError({
        operation: "WorktreeRelease.queue",
        command: "symbolic-ref",
        cwd,
        detail: "Expected a detached checkout for a detached save.",
      });
    }
    branch = "";
  } else {
    const branchRef = gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"]));
    if (!branchRef.startsWith("refs/heads/") || branchRef === input.durableRef)
      return yield* new GitCommandError({
        operation: "WorktreeRelease.queue",
        command: "symbolic-ref",
        cwd,
        detail: "The durable ref must be separate from the worktree branch.",
      });
    branch = branchRef.slice("refs/heads/".length);
  }
  const directory = path.join(input.stateDir, WORKTREE_RELEASE_DIRECTORY);
  const failBackupPrep = (error: unknown) => {
    const retry = retrySameRelease(input.saveIgnored === true);
    const issue = new InventoryIssue({
      check: "backup-directory-unavailable",
      detail: `backup directory could not be prepared (${recognizedErrorReason(error)})`,
      remedy:
        outOfSpaceRemedy(error, retry) ??
        `Ensure the T3 home release directory is accessible and ${retry}.`,
      cause: error,
    });
    return annotateRefusalSpan("inventory", issue).pipe(
      Effect.andThen(Effect.fail(new BackupError({ operation: "inventory", cause: issue }))),
    );
  };
  yield* Effect.tryPromise({
    try: () => makePrivateFolder(directory),
    catch: releaseIoError("create", directory),
  }).pipe(Effect.catch(failBackupPrep));
  const observedFamily = input.dbPath
    ? yield* observeFamily(input.dbPath, cwd, input.threadId, input.runId, branch)
    : { family: undefined, linkedOwner: false };
  const family = input.family ?? observedFamily.family;
  const linkedOwner = observedFamily.linkedOwner;
  const branchBase = detachedSave ? undefined : yield* readReleasedBranchBase(cwd, branch);
  if (branchBase) {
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
      if (property === "t3-merge-base-ref" && !/^refs\/(?:heads|remotes)\//.test(value))
        return yield* new GitCommandError({
          operation: "WorktreeRelease.queue",
          cwd,
          command: "git check-ref-format",
          detail: `${key} must name a local or remote ref.`,
        });
      yield* readGit(cwd, ["check-ref-format", reference]).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "WorktreeRelease.queue",
              cwd,
              command: "git check-ref-format",
              detail: `${key} contains an invalid ref.`,
              cause,
            }),
        ),
      );
    }
  }
  const head = (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
  const save = input.save;
  const refuseSave = (detail: string) =>
    new GitCommandError({
      operation: "WorktreeRelease.save",
      command: "save",
      cwd,
      detail,
    });
  const registration = save ? yield* worktreeRegistration(cwd, save.projectRoot) : null;
  if (
    save &&
    (!registration ||
      (family && !save.automatic) ||
      input.saveIgnored ||
      (detachedSave ? save.branch !== null : branch !== save.branch) ||
      head !== save.head ||
      identity !== save.identity ||
      linkedOwner)
  )
    return yield* refuseSave("The checkout or its owner changed. Refresh the queue.");
  if (save && registration) {
    const hold = yield* checkSavedTree(cwd, head, registration.common);
    if (hold) return yield* refuseSave(hold);
  }
  const request = yield* validateRequest({
    ...(save && registration
      ? {
          savedWork: {
            ...(save.automatic ? { automatic: true as const } : {}),
            ...(save.detached ? { detached: true as const } : {}),
            ...(save.runless ? { runless: true as const } : {}),
            projectId: save.projectId,
            generation: save.generation,
            common: registration.common,
          },
        }
      : {}),
    ...(family ? { family } : {}),
    threadId: input.threadId,
    runId: input.runId,
    worktreePath: cwd,
    branch,
    ...(branchBase ? { branchBase } : {}),
    durableRef: input.durableRef,
    ...(input.alsoDurable?.length ? { alsoDurable: input.alsoDurable } : {}),
    head,
    identity,
    ...(windowsSetupHost ? {} : { posixUmask: input.serverUmask ?? process.umask() }),
    ...(save || (yield* HostProcess.isWindows)
      ? { directoryIdentity: yield* checkoutDirectoryIdentity(cwd) }
      : {}),
  });
  const backups = yield* existingWorkspacePath(directory).pipe(Effect.catch(failBackupPrep));
  const modes = yield* checkModes(request, backups).pipe(Effect.mapError(modeFailure(cwd)));
  const admin =
    registration?.admin ??
    (yield* existingWorkspacePath(
      gitOutputLine(yield* readGit(cwd, ["rev-parse", "--absolute-git-dir"])),
    ));
  const extras = input.saveIgnored
    ? null
    : yield* captureSetupExtras(cwd, admin).pipe(
        // Without the setup baseline nothing is preserved, so ignored output keeps the checkout.
        Effect.catch((cause) =>
          Effect.logError("Setup output could not be captured for a worktree release", {
            worktree: NodePath.basename(cwd),
            reason: setupProofFailureReason(cause),
          }).pipe(Effect.as(null)),
        ),
      );
  if (save && (modes || extras?.hasOtherIgnored))
    return yield* refuseSave("Keep this checkout. It has private files or custom permissions.");
  let unpublished = true;
  if (save && registration) {
    const changed = yield* finalReleaseHold(request, save.projectRoot);
    if (changed) return yield* refuseSave(changed);
    const { origin } = savedWorkIntent(request, backups);
    const createdIntent = yield* Effect.acquireRelease(
      recordSavedWorkIntent(request, backups),
      (refs) =>
        unpublished && refs?.length
          ? Effect.gen(function* () {
              // Runs after the pin/origin finalizer (LIFO): retire a newly created owner claim
              // only when no pin or origin obligation for this save survives.
              const surviving = gitOutputLine(
                yield* readGit(save.projectRoot, [
                  "for-each-ref",
                  "--format=%(refname)",
                  request.durableRef,
                  ...(origin ? [origin] : []),
                ]),
              );
              if (surviving) return;
              for (const [ref, target] of refs) {
                const current = gitOutputLine(
                  yield* readGit(save.projectRoot, [
                    "for-each-ref",
                    "--format=%(refname)%00%(objectname)%00%(symref)",
                    ref,
                  ]),
                );
                if (!current || current !== ref + "\0" + target + "\0") continue;
                yield* readGit(save.projectRoot, ["update-ref", "--no-deref", "-d", ref, target]);
              }
            }).pipe(
              Effect.catch((cause) =>
                Effect.logError(
                  "Could not remove the ownership claim of a save that did not queue",
                  {
                    threadId: input.threadId,
                    refs: refs.map(([ref]) => ref),
                    cause,
                  },
                ),
              ),
            )
          : Effect.void,
    );
    if (!createdIntent) return yield* refuseSave("The saved checkout belongs to another owner.");
  }
  yield* saveWorktreeGcLog(cwd, admin);
  const capture: BackupCapture = {
    pending: Promise.resolve(),
    copies: [],
    allocatedBytes: 0,
  };
  const savedFiles =
    input.saveIgnored || extras?.records
      ? yield* Effect.acquireRelease(
          existingWorkspacePath(directory).pipe(
            Effect.flatMap((parent) =>
              fs.makeTempDirectory({ directory: parent, prefix: "saved-" }),
            ),
            Effect.catch(failBackupPrep),
          ),
          (saved) =>
            unpublished
              ? Effect.promise(() => capture.pending).pipe(
                  Effect.timeout("30 seconds"),
                  Effect.andThen(
                    Effect.tryPromise({
                      try: async (signal) => {
                        await discardCopies(cwd, saved, capture.copies, signal);
                        await discardUnpublished(cwd, saved);
                      },
                      catch: releaseIoError("discard the unpublished backup", saved),
                    }),
                  ),
                  Effect.catch((cause) =>
                    Effect.gen(function* () {
                      if (
                        errorErrnoCode(cause) === "ENOENT" &&
                        !(yield* fs.exists(saved).pipe(Effect.orElseSucceed(() => true)))
                      ) {
                        return;
                      }
                      const entry = failedEntry(cause)?.relativePath;
                      yield* Effect.logWarning("Retained unpublished worktree backup", {
                        threadId: input.threadId,
                        backup: NodePath.basename(saved),
                        ...(entry === undefined ? {} : { entry: displayRelativePath(entry) }),
                        reason: recognizedErrorReason(cause),
                      });
                    }),
                  ),
                )
              : Effect.void,
        )
      : undefined;
  if (savedFiles) {
    const records = extras?.records ?? (yield* worktreeStatus(cwd));
    yield* inspectIgnored(
      cwd,
      savedFiles,
      records,
      capture,
      undefined,
      undefined,
      input.saveIgnored === true,
    ).pipe(
      Effect.tapError((error) =>
        isBackupError(error) ? annotateRefusalSpan(error.operation, error.cause) : Effect.void,
      ),
    );
  }
  const savedSetupCaches =
    savedFiles && extras?.caches.length
      ? {
          roots: extras.caches,
          digest: yield* Effect.gen(function* () {
            const links = yield* BackupLinks;
            const maxEntries = yield* WorktreeBackupInventoryLimit;
            return yield* checkSavedCaches(
              savedFiles,
              (signal) =>
                savedCacheDigest(savedFiles, extras.caches, signal, links.lstat, maxEntries),
              { saveIgnored: input.saveIgnored === true, context: "capture" },
            );
          }).pipe(
            Effect.catchTags({
              WorktreeInventoryIssue: (issue) =>
                annotateRefusalSpan("inventory", issue).pipe(
                  Effect.andThen(
                    Effect.fail(new BackupError({ operation: "inventory", cause: issue })),
                  ),
                ),
            }),
          ),
        }
      : undefined;
  const savedRequest = {
    ...request,
    ...(savedFiles ? { savedFiles, savedAllocatedBytes: capture.allocatedBytes } : {}),
    ...(capture.copies.length ? { savedCopiesV1: capture.copies } : {}),
    ...(extras?.records ? { savedSetupExtras: true as const } : {}),
    ...(savedSetupCaches ? { savedSetupCaches } : {}),
    ...(extras?.records === "" ? { requiresSetupProof: true as const } : {}),
  };
  const checked =
    savedFiles && modes
      ? yield* recaptureModes(request, modes, backups).pipe(Effect.mapError(modeFailure(cwd)))
      : modes;
  const approved = yield* bindModes(savedRequest, checked).pipe(Effect.mapError(modeFailure(cwd)));
  if (save && registration) {
    // Use the original branch during preflight. Only an approved snapshot gets a durable pin.
    const hold = yield* releaseHold(approved, save.projectRoot, { preflight: true, backups });
    if (hold) return yield* refuseSave(hold);
    const trialHold = yield* checkSavedTree(cwd, approved.head, registration.common, "verify").pipe(
      HostResources.withNewWorkspaceDiskReservation,
    );
    if (trialHold) return yield* refuseSave(trialHold);
    const changed = yield* finalReleaseHold(approved, save.projectRoot, { registration, backups });
    if (changed) return yield* refuseSave(changed);
    // Only a queued save keeps newly created refs: a manual pin or origin would make the branch private.
    const { origin } = savedWorkIntent(approved, backups);
    const created = yield* Effect.acquireRelease(
      writeSavedRefs(approved, [
        [approved.durableRef, approved.head],
        ...(origin ? [[origin, approved.head] as const] : []),
      ]),
      (refs) =>
        unpublished && refs?.length
          ? Effect.forEach(
              refs,
              ([ref, target]) =>
                Effect.gen(function* () {
                  const current = gitOutputLine(
                    yield* readGit(save.projectRoot, [
                      "for-each-ref",
                      "--format=%(refname)%00%(objectname)%00%(symref)",
                      ref,
                    ]),
                  );
                  if (!current || current !== ref + "\0" + target + "\0") return;
                  yield* readGit(save.projectRoot, ["update-ref", "--no-deref", "-d", ref, target]);
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.logError("Could not remove the ref of a save that did not queue", {
                      threadId: input.threadId,
                      ref,
                      cause,
                    }),
                  ),
                ),
              { discard: true },
            )
          : Effect.void,
    );
    if (!created) return yield* refuseSave("The saved checkout belongs to another owner.");
    const proof = yield* savedRefsHold(approved, save.projectRoot);
    if (proof) {
      return yield* refuseSave(
        created.some(([ref]) => ref === approved.durableRef)
          ? "The branch or save state changed before the save was queued. The checkout is unchanged; refresh the queue and try again."
          : proof,
      );
    }
  }
  const body = yield* encodeRequest(approved);
  const store = yield* Effect.serviceOption(WorktreeOwnershipStore);
  const dbPath = input.dbPath ?? path.join(input.stateDir, STATE_DB_FILENAME);
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (Option.isSome(store)) {
        yield* store.value.queueRelease({ request: approved, requestJson: body });
      } else {
        yield* queueReleaseInDatabase(dbPath, approved, body);
      }
      unpublished = false;
    }),
  );
  return {
    file: worktreeReleaseName(cwd),
    linkedOwner,
    savedFiles,
    independentCopies: capture.copies.length,
    savedAllocatedBytes: capture.allocatedBytes,
  };
}, Effect.scoped);

type RegularMetadataRead =
  | Awaited<ReturnType<WorktreeMetadata["readRegularMetadataFile"]>>
  | { readonly kind: "error"; readonly error: unknown };

const readRegularMetadataFile = Effect.fn("WorktreeRelease.readRegularMetadataFile")(function* (
  file: string,
  maxBytes: number,
  metadata: WorktreeMetadata = new WorktreeMetadata(),
): Effect.fn.Return<RegularMetadataRead> {
  return yield* Effect.tryPromise({
    try: (): Promise<RegularMetadataRead> => metadata.readRegularMetadataFile(file, maxBytes),
    catch: releaseIoError("read worktree metadata", file),
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed<RegularMetadataRead>(
        isWorktreeReleaseIoError(error) &&
          error.cause instanceof Error &&
          "code" in error.cause &&
          error.cause.code === "ELOOP"
          ? { kind: "not-regular" }
          : { kind: "error", error },
      ),
    ),
  );
});

const COMMIT_SCISSORS_ADVICE =
  "Do not modify or remove the line above. Everything below it will be ignored.";

const commitTemplateSentence = (prefix: string) =>
  `Lines starting with '${prefix}' will be ignored, and an empty message aborts the commit.`;

const commitScissorsLine = (prefix: string) =>
  `${prefix} ------------------------ >8 ------------------------`;

const normalizeCommitMessage = (value: string) => value.replaceAll("\r\n", "\n").replace(/\n$/, "");

const commentText = (lines: readonly string[], prefix: string) =>
  lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim())
    .filter(Boolean)
    .join(" ");

const commitMessagePreserved = Effect.fn("WorktreeRelease.verifyCommitMessage")(function* (
  bytes: Buffer,
  commits: ReadonlySet<string>,
  readHistoryGit: (
    args: string[],
    options?: Parameters<typeof readGit>[2],
  ) => ReturnType<typeof readGit>,
) {
  if (!NodeBuffer.isUtf8(bytes)) return false;
  const draft = bytes.toString("utf8");
  // A power cut can leave the file zero-filled; with no text it holds no message to keep.
  if (draft.replaceAll("\0", "").trim() === "") return true;
  if (draft.includes("\0") || draft.includes("\uFFFD")) return false;
  const rawMessages = yield* readHistoryGit(
    ["log", "-z", "--no-walk=unsorted", "--format=%B", "--stdin", "--"],
    { maxOutputBytes: 16 * 1024 * 1024, stdin: [...commits].join("\n") + "\n" },
  );
  if (!rawMessages.endsWith("\0")) return false;
  const committed = new Set(
    rawMessages
      .slice(0, -1)
      .split("\0")
      .filter((message) => !message.includes("\uFFFD"))
      .map(normalizeCommitMessage),
  );
  if (committed.has(normalizeCommitMessage(draft))) return true;
  // Editor commits (merge/rebase --continue, commit -e) leave Git's comment or scissors template in
  // COMMIT_EDITMSG; -m/-F commits keep comment lines, so clean only when Git's template is present.
  const commentString = gitOutputLine(
    yield* readHistoryGit(["config", "--default", "", "--get", "core.commentString"]),
  );
  const prefix =
    commentString !== ""
      ? commentString
      : gitOutputLine(
          yield* readHistoryGit(["config", "--default", "#", "--get", "core.commentChar"]),
        );
  if (prefix === "" || prefix === "auto") return false;
  const lines = draft.split(/\r?\n/);
  const cutIndex = lines.indexOf(commitScissorsLine(prefix));
  const hasScissorsTemplate =
    cutIndex !== -1 &&
    commentText(lines.slice(cutIndex + 1, cutIndex + 6), prefix).includes(COMMIT_SCISSORS_ADVICE);
  const bodyLines = hasScissorsTemplate ? lines.slice(0, cutIndex) : lines;
  const body = hasScissorsTemplate ? bodyLines.join("\n") : draft;
  if (hasScissorsTemplate) {
    // commit.cleanup=scissors drops the cut line and below without stripping comments above it.
    const cleaned = yield* readHistoryGit(["stripspace"], { stdin: body });
    if (!cleaned.includes("\uFFFD") && committed.has(normalizeCommitMessage(cleaned))) return true;
  }
  if (!commentText(bodyLines, prefix).includes(commitTemplateSentence(prefix))) return false;
  const stripped = yield* readHistoryGit(["stripspace", "--strip-comments"], { stdin: body });
  return !stripped.includes("\uFFFD") && committed.has(normalizeCommitMessage(stripped));
});

const windowsInspectionHold = (
  root: string,
  options: Parameters<typeof checkWindowsWorktreeFiles>[1],
  reason: string,
) =>
  Effect.tryPromise({
    try: (signal) => checkWindowsWorktreeFiles(root, { ...options, signal }),
    catch: releaseIoError("inspect Windows worktree files", root),
  }).pipe(
    Effect.timeout(Duration.millis(SETUP_STEP_LIMIT_MS)),
    Effect.as(null),
    Effect.catch((error) =>
      Effect.succeed(
        error.cause instanceof WindowsWorktreeInspectionError
          ? `${reason} (${error.cause.detail})`
          : failedCheckHold(reason, "inspecting Windows worktree files", error),
      ),
    ),
  );

const worktreeRegistration = Effect.fn("WorktreeRelease.registration")(function* (
  cwd: string,
  projectRoot: string,
) {
  const path = yield* Path.Path;
  const admin = yield* existingWorkspacePath(
    gitOutputLine(yield* readGit(cwd, ["rev-parse", "--absolute-git-dir"])),
  );
  const common = yield* existingWorkspacePath(
    gitOutputLine(
      yield* readGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ),
  );
  const backlink = yield* readRegularMetadataFile(path.join(admin, "gitdir"), 64 * 1024);
  if (backlink.kind !== "ok") return null;
  const backPointer = gitOutputLine(backlink.bytes.toString("utf8"));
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
  const refuse = (detail: string, cause?: unknown) =>
    new GitCommandError({
      operation: "WorktreeRelease.recoverCheckout",
      command: "restore",
      cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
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
  const detached =
    branch === "" ||
    options.original?.savedWork?.detached === true ||
    options.restore?.savedWork?.detached === true;
  const headMatchesBranch = Effect.gen(function* () {
    if (detached) {
      return (
        gitOutputLine(yield* readGit(cwd, ["rev-parse", "--symbolic-full-name", "HEAD"])) === "HEAD"
      );
    }
    return gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"])) === "refs/heads/" + branch;
  });
  const registration = yield* worktreeRegistration(cwd, projectRoot);
  if (!registration || !(yield* headMatchesBranch))
    return yield* refuse("The restored checkout belongs to another repository or branch.");
  const { admin } = registration;
  const restore = options.restore;
  const modes = restore?.trackedModesV1;
  const maskHold = restore && umaskHold(restore);
  if (maskHold) return yield* refuse(maskHold);
  if (
    restore &&
    (!modes ||
      windowsSetupHost ||
      restore.worktreePath !== cwd ||
      restore.branch !== branch ||
      modes.common !== registration.common ||
      modes.binding !== modeBinding(restore) ||
      matchesFilesystemIdentity(identity, restore.identity))
  )
    return yield* refuse("The restored checkout does not match the permission receipt.");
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
      if (
        options.setup === "reserved" &&
        (yield* trackedStatus).split("\0").some((entry) => entry[0] === "D" || entry[1] === "D")
      )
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
    // Permission-bound files must be born private, before a hook can observe them.
    yield* readGit(cwd, modes ? ["read-tree", "HEAD"] : ["read-tree", "-m", "-u", "HEAD"]);
  }
  if (!(yield* fs.exists(index))) return yield* refuse("The restored checkout has no index.");
  yield* readGit(cwd, ["diff-index", "--cached", "--quiet", "HEAD", "--"]);
  yield* verifyVisibleTrackedFiles;
  const finish = Effect.fnUntraced(function* () {
    if (modes) yield* verifyRestoredModes(cwd, modes.files, yield* trackedIndex(cwd));
    if (!pendingHook) return;
    const before = (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
    yield* hook("finish");
    const files = yield* fs.readDirectory(admin);
    if (
      files.includes("locked") ||
      files.some((entry) => entry.endsWith(".lock")) ||
      !(yield* headMatchesBranch) ||
      (yield* readGit(cwd, ["rev-parse", "--verify", "HEAD"])).trim() !== before ||
      (yield* trackedStatus)
    )
      return yield* refuse("The restored checkout changed during its post-checkout hook.");
    if (modes) yield* verifyRestoredModes(cwd, modes.files, yield* trackedIndex(cwd));
  });
  const changes = yield* trackedStatus;
  if (!changes && options.original) {
    const original = options.original;
    if (original.trackedModesV1) {
      const hold = yield* verifyOriginalModes(
        original,
        registration,
        yield* trackedIndex(cwd),
        original.backupDirectory,
      );
      if (hold) return yield* refuse(hold);
    }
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
      let idle: IdleBackup | undefined;
      if (verifySetup) {
        const unverified = (error: unknown) => {
          const reason = setupProofFailureReason(error);
          const detail =
            reason === "verification timed out" || reason === "setup proof is malformed"
              ? `The original checkout's setup files could not be verified: ${reason}.`
              : `The original checkout's setup files could not be verified (${reason}).`;
          return refuse(detail, error);
        };
        const proof = yield* readCheckoutSetupProof(cwd, admin, projectRoot).pipe(
          Effect.mapError(unverified),
        );
        const extras =
          proof &&
          (yield* setupExtras(proof, cwd, ignored, verifiedSetup(original)).pipe(
            Effect.mapError(unverified),
          ));
        if (extras === null)
          return yield* refuse("The original checkout lost or changed its setup files.");
        records = extras.records;
        if (extras.absent && proof) idle = { proof, caches: original.savedSetupCaches };
        if (records && !saved) return yield* refuse("The original checkout has new ignored files.");
      }
      if (saved) {
        const recoveryIgnoredDetail = (error: unknown) => {
          const issue = findInventoryIssue(error);
          return `The original checkout no longer matches its saved files${issue ? `: ${issue.detail}` : ""}.`;
        };
        yield* inspectIgnored(
          cwd,
          saved,
          records,
          "verify-original",
          idle,
          original.savedCopiesV1,
        ).pipe(
          Effect.catchTags({
            WorktreeBackupError: (error) =>
              Effect.fail(refuse(recoveryIgnoredDetail(error), error)),
            WorktreeReleaseIoError: (error) =>
              Effect.fail(refuse(recoveryIgnoredDetail(error), error)),
          }),
        );
      }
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
      const missing = new Set(entries.map((entry) => entry.slice(3)));
      if (modes) {
        if (!pendingHook) return yield* refuse("The restored checkout lost tracked files.");
        const files = modes.files.filter((file) => missing.delete(file.path));
        if (files.length) yield* reproduceModes(cwd, files, yield* trackedIndex(cwd), false);
      }
      // The index still matches HEAD. Write only its missing paths and never replace existing files.
      if (missing.size)
        yield* readGit(cwd, ["checkout-index", "-z", "--stdin"], {
          stdin: [...missing].join("\0") + "\0",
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
      (request.savedWork && anchor[1] !== request.head) ||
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
  if (request.savedWork?.detached) return null;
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

// An interrupted removal lasts longer than the approval that first checked these refs.
const releaseHistory = Effect.fn("WorktreeRelease.inspectHistory")(function* (input: {
  preflight?: boolean;
  request: ReleaseRequest;
  projectRoot: string;
  cwd: string;
  admin: string;
  common: string;
  staged?: true;
}) {
  const { request, projectRoot, cwd, admin, common, staged } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readHistoryGit = (args: string[], options?: Parameters<typeof readGit>[2]) =>
    readGit(cwd, staged ? ["--git-dir", admin, "--work-tree", cwd, ...args] : args, options);
  const metadata = new WorktreeMetadata();
  const observe = (file: string, kind: "directory" | "file") =>
    Effect.tryPromise({
      try: () => metadata.observe(file, kind),
      catch: releaseIoError("inspect worktree metadata", file),
    });
  if (!(yield* observe(admin, "directory"))) return "worktree metadata requires its owner";
  const repositoryHold = yield* releaseRepositoryHold(request, staged ? projectRoot : cwd, common);
  if (repositoryHold) return repositoryHold;
  const anchors =
    input.preflight && request.savedWork
      ? [request.head]
      : yield* releaseAnchors(request, readHistoryGit);
  if (typeof anchors === "string") return anchors;
  const holdsOnlyFolders = Effect.fnUntraced(function* (directory: string) {
    const folders = [directory];
    for (const folder of folders) {
      if (!(yield* observe(folder, "directory"))) return false;
      const children = yield* fs.readDirectory(folder);
      if (children.length + folders.length > 257) return false;
      for (const child of children) folders.push(path.join(folder, child));
    }
    return true;
  });
  const currentHead = (yield* readHistoryGit(["rev-parse", "--verify", "HEAD"])).trim();
  if (!oid.test(currentHead)) return "worktree history could not be inspected";
  if (windowsSetupHost && !staged) {
    const hold = yield* windowsInspectionHold(
      admin,
      { scanTimeoutMs: 15_000 },
      "worktree metadata requires its owner",
    );
    if (hold) return hold;
  }
  const tips = new Set([request.head, currentHead]);
  const worktreeTips = new Set([request.head, currentHead]);
  let commitMessage: Buffer | null = null;
  let setupProof: Awaited<ReturnType<typeof readSetupProof>> = null;
  if (!staged) {
    const initialAdminEntries = yield* fs.readDirectory(admin);
    if (initialAdminEntries.some((entry) => entry.startsWith(idleInstallName))) {
      yield* Effect.tryPromise({
        try: () => reconcileIdleInstall(projectRoot, cwd),
        catch: (cause) => new IdleInstallReconcileError({ cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not reconcile interrupted offline setup before release", {
            cwd,
            cause: error.cause,
          }),
        ),
      );
    }
  }
  for (const name of yield* fs.readDirectory(admin)) {
    if (!windowsSetupHost && isSharedIndex(name)) {
      const file = path.join(admin, name);
      const verified = yield* Effect.tryPromise({
        try: () => metadata.observeSharedIndex(file),
        catch: releaseIoError("verify shared index", file),
      });
      if (!verified) return `worktree metadata ${name} requires its owner`;
      continue;
    }
    if (
      ["HEAD", "index", "commondir", "gitdir"].includes(name) ||
      (staged && (name === "locked" || name === windowsRemovalPlanName))
    ) {
      if (!(yield* observe(path.join(admin, name), "file")))
        return "worktree metadata requires its owner";
      continue;
    }
    if (name === setupProofName) {
      if (!(yield* observe(path.join(admin, name), "file")))
        return "worktree setup metadata requires its owner (Unrecognized setup proof)";
      const read = yield* Effect.result(readCheckoutSetupProof(cwd, admin, projectRoot));
      if (Result.isFailure(read))
        return isTimedOut(read.failure)
          ? "reading worktree setup metadata timed out"
          : `worktree setup metadata requires its owner (${setupProofFailureReason(read.failure)})`;
      setupProof = read.success;
      if (!setupProof) return "worktree setup metadata requires its owner";
      continue;
    }
    let file = path.join(admin, name);
    // Git keeps the emptied folders of a deleted worktree-only ref (refs/worktree, refs/bisect)
    // and of its reflog under logs/refs.
    if (name === "refs") {
      if (!(yield* holdsOnlyFolders(file))) return "worktree has private refs";
      continue;
    }
    if (name === "AUTO_MERGE") {
      const read = yield* readRegularMetadataFile(file, 65, metadata);
      if (read.kind === "error")
        return failedCheckHold(
          "worktree metadata requires its owner",
          "reading worktree metadata",
          read.error,
        );
      if (read.kind !== "ok") return "worktree metadata requires its owner";
      const marker = read.bytes.toString("utf8");
      const tree = (yield* readHistoryGit([
        "rev-parse",
        "--verify",
        currentHead + "^{tree}",
      ])).trim();
      if (!oid.test(tree) || marker !== tree + "\n")
        return "worktree has an unpreserved auto-merge tree";
      continue;
    }
    if (name === "MERGE_RR") {
      // With rerere enabled, every commit rewrites MERGE_RR; an empty file tracks no conflict.
      const read = yield* readRegularMetadataFile(file, 0, metadata);
      if (read.kind === "error")
        return failedCheckHold(
          "worktree metadata MERGE_RR requires its owner",
          "reading worktree metadata",
          read.error,
        );
      if (read.kind !== "ok" || read.bytes.length !== 0)
        return "worktree metadata MERGE_RR requires its owner";
      continue;
    }
    if (name === "REBASE_HEAD") {
      // A completed rebase can leave REBASE_HEAD behind; an active rebase still holds via rebase-merge/rebase-apply.
      const read = yield* readRegularMetadataFile(file, 65, metadata);
      if (read.kind === "error")
        return failedCheckHold(
          "worktree metadata REBASE_HEAD requires its owner",
          "reading worktree metadata",
          read.error,
        );
      if (read.kind !== "ok") return "worktree metadata REBASE_HEAD requires its owner";
      const marker = read.bytes.toString("utf8");
      const hash = marker.endsWith("\n") ? marker.slice(0, -1) : "";
      if (!oid.test(hash) || /^0+$/.test(hash)) return "worktree history could not be inspected";
      const objectType = yield* Effect.result(readHistoryGit(["cat-file", "-t", hash]));
      if (Result.isFailure(objectType) || objectType.success.trim() !== "commit")
        return "worktree history could not be inspected";
      tips.add(hash);
      worktreeTips.add(hash);
      continue;
    }
    if (name === "COMMIT_EDITMSG") {
      const read = yield* readRegularMetadataFile(file, maxWorktreeMetadataBytes, metadata);
      if (read.kind === "error")
        return failedCheckHold(
          "worktree metadata COMMIT_EDITMSG requires its owner",
          "reading worktree metadata",
          read.error,
        );
      if (read.kind === "too-large") return "worktree metadata exceeds inspection limit";
      if (read.kind !== "ok") return "worktree metadata COMMIT_EDITMSG requires its owner";
      commitMessage = read.bytes;
      continue;
    }
    if (name === "logs") {
      if (!(yield* observe(file, "directory"))) return "worktree has private reflogs";
      const logs = yield* fs.readDirectory(file);
      for (const log of logs)
        if (log !== "HEAD" && (log !== "refs" || !(yield* holdsOnlyFolders(path.join(file, log)))))
          return "worktree has private reflogs";
      if (!logs.includes("HEAD")) continue;
      file = path.join(file, "HEAD");
    } else if (!["ORIG_HEAD", "FETCH_HEAD", "gc.log"].includes(name))
      return `worktree metadata ${name} requires its owner`;
    const read = yield* readRegularMetadataFile(file, maxWorktreeMetadataBytes, metadata);
    if (read.kind === "error")
      return failedCheckHold(
        "worktree metadata requires its owner",
        "reading worktree metadata",
        read.error,
      );
    if (read.kind === "too-large") return "worktree metadata exceeds inspection limit";
    if (read.kind !== "ok") return `worktree metadata ${name} requires its owner`;
    if (name === "gc.log") {
      const saved = yield* readRegularMetadataFile(
        savedGcLogPath(common, read.bytes),
        maxWorktreeMetadataBytes,
        metadata,
      );
      if (saved.kind !== "ok" || !saved.bytes.equals(read.bytes))
        return "worktree has unpreserved Git diagnostics";
      continue;
    }
    const hashes = readWorktreeTips(read.bytes, name);
    if (!hashes) return "worktree history could not be inspected";
    for (const hash of hashes) {
      tips.add(hash);
      if (name !== "FETCH_HEAD") worktreeTips.add(hash);
    }
  }
  const stdin =
    [...tips].map((hash) => hash + "^{commit}\n").join("") +
    anchors.map((hash) => "^" + hash + "^{commit}\n").join("");
  if ((yield* readHistoryGit(["rev-list", "--max-count=1", "--stdin"], { stdin })).trim())
    return "worktree has commits outside the durable ref";
  if (
    commitMessage !== null &&
    !(yield* commitMessagePreserved(commitMessage, worktreeTips, readHistoryGit))
  )
    return "worktree contains an unpreserved commit message";
  const unchanged = Effect.tryPromise({
    try: () => metadata.unchanged(),
    catch: releaseIoError("recheck worktree metadata", admin),
  });
  if (!(yield* unchanged)) return "worktree metadata changed during inspection";
  return { setupProof, unchanged };
});

interface ReleaseHoldOptions {
  /** The release backups folder, whose saved copies of pnpm aliases count as known links. */
  readonly backups?: string | undefined;
}

export const releaseHold = Effect.fn("WorktreeRelease.inspect")(function* (
  request: ReleaseRequest,
  projectRoot: string,
  options: ReleaseHoldOptions & { readonly preflight?: boolean } = {},
) {
  const preflight = options.preflight ?? false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = request.worktreePath;
  const maskHold = umaskHold(request);
  if (maskHold) return maskHold;
  if (
    (request.family || request.trackedModesV1) &&
    !(yield* supportsFamilyCheckoutHook((args) => readGit(cwd, args)))
  )
    return familyHookUnavailable;
  const registration = yield* registeredReleaseCheckout(request, projectRoot);
  if (typeof registration === "string") return registration;
  const { admin, common } = registration;
  if (request.savedWork && !preflight) {
    if (common !== request.savedWork.common) return "repository changed since saving work";
    const hold = yield* checkSavedTree(cwd, request.head, common);
    if (hold) return hold;
  }
  const history = yield* releaseHistory({ request, projectRoot, cwd, admin, common, preflight });
  if (typeof history === "string") return history;
  const { setupProof } = history;
  const index = yield* trackedIndex(cwd);
  if (index && !index.endsWith("\0")) return "incomplete worktree index";
  const trackedLinks: string[] = [];
  for (const item of index.split("\0").filter(Boolean)) {
    const entry = /^H (100644|100755|120000|160000) [a-f0-9]+ 0\t/.exec(item);
    if (!entry) return "worktree index contains hidden changes";
    if (windowsSetupHost && entry[1] === "120000") trackedLinks.push(item.slice(entry[0].length));
    if (entry[1] !== "160000") continue;
    // Git status can omit arbitrary files inside an uninitialized gitlink.
    const name = item.slice(entry[0].length);
    if (
      name.includes("\uFFFD") ||
      path.isAbsolute(name) ||
      name.split(/[\\/]/).some((part) => !part || part === "." || part === "..")
    )
      return "gitlink path could not be inspected";
    const target = path.join(cwd, name);
    if (
      (yield* existingWorkspacePath(target)) !== target ||
      !(yield* lstatReleaseEntry(target)).isDirectory() ||
      (yield* fs.readDirectory(target)).length
    )
      return "gitlink contains local data";
  }
  const status = yield* worktreeStatus(cwd);
  if (status.split("\0").some((record) => record && !record.startsWith("!! ")))
    return "worktree contains tracked, untracked or ignored local data";
  if (request.requiresSetupProof && !setupProof)
    return "worktree setup metadata requires its owner";
  const fullBackup = request.savedFiles !== undefined && !request.savedSetupExtras;
  if (windowsSetupHost && (!status || request.savedFiles || setupProof)) {
    const hold = yield* windowsInspectionHold(
      cwd,
      {
        links: [...trackedLinks, ...(setupProof?.links.map((link) => link.name) ?? [])],
        modules: fullBackup ? [] : Object.keys(setupProof?.modules ?? {}),
      },
      "Windows worktree contains data or filesystem entries that could not be verified",
    );
    if (hold) return hold;
  }
  const ignoredCopyHold = (savedFiles: string, records: string, idle?: IdleBackup) =>
    inspectIgnored(
      cwd,
      savedFiles,
      records,
      idle ? "verify-original" : undefined,
      idle,
      request.savedCopiesV1,
    ).pipe(
      Effect.as(null),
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
    const hold =
      status || request.savedCopiesV1 ? yield* ignoredCopyHold(request.savedFiles, status) : null;
    if (hold) return hold;
  } else if (status || setupProof || request.savedSetupExtras) {
    // An in-place receipt only authorizes a setup retry. It never vouches for the installed files.
    if (!setupProof || setupProof.inPlace)
      return "worktree contains tracked, untracked or ignored local data";
    const checked = yield* Effect.result(
      setupExtras(setupProof, cwd, status, verifiedSetup(request)),
    );
    if (Result.isFailure(checked))
      return isTimedOut(checked.failure)
        ? "verifying standard setup output timed out"
        : `${SETUP_OUTPUT_HOLD} (${setupProofFailureReason(checked.failure)})`;
    const extras = checked.success;
    if (extras === null) return SETUP_OUTPUT_HOLD;
    if (extras.records || request.savedCopiesV1 || (extras.absent && request.savedSetupExtras)) {
      const hold = request.savedFiles
        ? yield* ignoredCopyHold(
            request.savedFiles,
            extras.records,
            extras.absent ? { proof: setupProof, caches: request.savedSetupCaches } : undefined,
          )
        : IGNORED_COPY_HOLD;
      if (hold) return hold;
      if (windowsSetupHost) {
        // Setup output is vouched for by the receipt. Anything added inside it is ordinary data.
        const additions = setupAdditionsInside(setupProof, extras.records);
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
  if (request.trackedModesV1) {
    if (request.trackedModesV1.binding !== modeBinding(request))
      return "tracked permissions belong to a different release request";
    const trial = yield* Effect.result(
      reproduceModes(cwd, request.trackedModesV1.files, index, true),
    );
    if (Result.isFailure(trial))
      return failedCheckHold(
        "tracked permissions could not be restored",
        "testing permission recovery",
        trial.failure,
      );
  }
  const finalHold = yield* finalReleaseHold(request, projectRoot, {
    registration,
    index,
    backups: options.backups,
  });
  if (finalHold) return finalHold;
  return (yield* history.unchanged) ? null : "worktree metadata changed during inspection";
});

const finalReleaseHold = Effect.fn("WorktreeRelease.finalHold")(function* (
  request: ReleaseRequest,
  projectRoot: string,
  options: ReleaseHoldOptions & {
    readonly registration?: { admin: string; common: string } | undefined;
    readonly index?: string | undefined;
  } = {},
) {
  const cwd = request.worktreePath;
  const { registration } = options;
  if (registration) {
    const metadataHold = yield* verifyOriginalModes(
      request,
      registration,
      options.index ?? (yield* trackedIndex(cwd)),
      options.backups,
    );
    if (metadataHold) return metadataHold;
  }

  // Filesystem and history inspection may take minutes. Bind the resulting clearance to the
  // original linked checkout, branch and commit again immediately before returning it.
  const finalRegistration = yield* registeredReleaseCheckout(request, projectRoot);
  if (typeof finalRegistration === "string") return finalRegistration;
  if (
    registration &&
    (finalRegistration.admin !== registration.admin ||
      finalRegistration.common !== registration.common)
  )
    return "checkout registration changed";
  const binding = gitOutputLine(
    yield* readGit(cwd, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]),
  ).split(/\r?\n/);
  if (request.savedWork?.detached) {
    if (binding.length !== 2 || binding[1] !== "HEAD")
      return "checkout branch changed since release was queued";
  } else {
    const branchRef = "refs/heads/" + request.branch;
    // A detached HEAD resolves to "HEAD". Also reject a new symbolic alias of the approved branch.
    if (
      binding.length !== 2 ||
      binding[1] !== branchRef ||
      gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "--no-recurse", "HEAD"])) !== branchRef
    )
      return "checkout branch changed since release was queued";
  }
  if (binding[0] !== request.head) return "checkout HEAD changed since release was queued";
  return null;
});
