// @effect-diagnostics nodeBuiltinImport:off
import * as NodeBuffer from "node:buffer";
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
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  OrchestrationV2AppThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { STATE_DB_FILENAME, WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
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
  BackupLinks,
  discardCopies,
  inodeKey,
  preserveGroup,
  verifyCopies,
  verifySavedPair,
  type BackupGroup,
  type SavedCopy,
} from "./worktreeBackup.ts";
import { gitErrorLines } from "../vcs/GitVcsDriverCore.ts";
import { matchesFilesystemIdentity } from "../../../../scripts/lib/worktree-identity.ts";
import {
  inspectPosixMetadata,
  octalMode,
} from "../../../../scripts/lib/posix-worktree-metadata.ts";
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
import { SETUP_STEP_LIMIT_MS } from "../../../../scripts/lib/worktree-setup-progress.ts";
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
  readonly restore?: ReleaseRequest;
  /** A claimed removal may resume the original checkout only after a read-only verification. */
  readonly original?: ReleaseRequest & {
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
  if (request.branch === thread.branch) {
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
  copies: SavedCopy[];
  allocatedBytes: number;
};

async function allCompleted<A>(tasks: Promise<A>[]) {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

class BackupError extends Schema.TaggedError<BackupError>()("WorktreeBackupError", {
  operation: Schema.Literals(["inventory", "capture", "verification"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    if (this.operation === "inventory")
      return "Could not safely inspect all ignored files. Move any nested repositories or special files outside the checkout, check permissions and retry release-worktree with --save-ignored.";
    return this.operation === "capture"
      ? "Could not preserve ignored files by hard link or independent copy. Check disk space and file permissions, stop writers and retry release-worktree with --save-ignored."
      : "Independent backup no longer matches the original files. Stop writers and retry release-worktree with --save-ignored.";
  }
}
const isBackupError = Schema.is(BackupError);

async function saveGroups(
  cwd: string,
  saved: string,
  groups: Map<string, BackupGroup>,
  links: typeof BackupLinks.Service,
  capture: BackupCapture,
  signal: AbortSignal,
) {
  const capacity = { limit: await links.limit(cwd, signal), link: links.link };
  const pending = groups.values();
  const worker = async () => {
    for (const group of pending) {
      signal.throwIfAborted();
      const bytes = await preserveGroup(cwd, saved, group, capacity, capture.copies, signal);
      capture.allocatedBytes += bytes;
    }
  };
  await allCompleted(
    Array.from({ length: Math.min(groups.size, 16) }, () =>
      worker().catch((error: unknown) => {
        groups.clear();
        throw error;
      }),
    ),
  );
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
      await verifySavedPair(original, target);
      await NodeFSP.unlink(target);
    }
  }
  await NodeFSP.rmdir(saved);
}

const checkSavedCaches = <A>(saved: string, read: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: releaseIoError("check preserved setup caches", saved),
  }).pipe(Effect.timeout("10 minutes"));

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
) {
  const capture = typeof operation === "object" ? operation : undefined;
  const platform = yield* HostProcess.Platform;
  const saved = yield* existingWorkspacePath(savedFiles);
  if (saved !== savedFiles || saved === cwd || saved.startsWith(cwd + NodePath.sep)) return false;
  const pending: string[] = [];
  const groups = new Map<string, BackupGroup>();
  const symlinkInodes = new Set<string>();
  const independent = new Set(copies?.flatMap((copy) => copy.names));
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
    const caches = idle?.caches;
    if (idle && !pending.length && !caches?.roots.length) return false;
    if (idle && caches) {
      if (
        !(yield* checkSavedCaches(saved, (signal) =>
          matchesSavedCaches(saved, idle.proof, caches, signal),
        ))
      )
        return false;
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
            const relative = name.split(NodePath.sep).join("/");
            if (capture && original.isFile()) {
              const inode = inodeKey(original);
              const group = groups.get(inode);
              if (group) group.names.push(relative);
              else groups.set(inode, { inode, names: [relative] });
              return [];
            }
            if (independent.delete(relative)) return [];
            if (capture && !symlinkInodes.has(inodeKey(original))) {
              symlinkInodes.add(inodeKey(original));
              capture.allocatedBytes += Number(original.blocks * 512n);
            }
            if (capture && platform === "darwin" && original.isSymbolicLink()) {
              const siblings = symlinks.get(targetParent) ?? [];
              siblings.push(source);
              symlinks.set(targetParent, siblings);
            } else {
              if (capture) await NodeFSP.link(source, target);
              await verifySavedPair(source, target);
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
                verifySavedPair(source, NodePath.join(parent, NodePath.basename(source))),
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
      catch: (cause) =>
        capture || copies
          ? new BackupError({ operation: capture ? "inventory" : "verification", cause })
          : releaseIoError("save ignored files", saved)(cause),
    }).pipe(Effect.timeout("30 seconds"));
    for (const children of results) {
      for (const child of children) pending.push(child);
    }
    count += batch.length;
    if (count + pending.length > 2_000_000) return false;
  }
  if (capture && groups.size) {
    const links = yield* BackupLinks;
    yield* Effect.tryPromise({
      try: (signal) => {
        const work = saveGroups(cwd, saved, groups, links, capture, signal);
        capture.pending = work.then(
          () => undefined,
          () => undefined,
        );
        return work;
      },
      catch: (cause) => new BackupError({ operation: "capture", cause }),
    });
  }
  const retained = capture?.copies ?? copies;
  if (retained?.length) {
    const live = (name: string) => !idle?.caches?.roots.some((root) => name.startsWith(root + "/"));
    if ([...independent].some(live)) return false;
    yield* Effect.tryPromise({
      try: (signal) => verifyCopies(cwd, saved, retained, signal, live),
      catch: (cause) => new BackupError({ operation: "verification", cause }),
    });
  }
  return true;
}, Effect.timeout("10 minutes"));

// Observe one SQLite snapshot, including archived threads. Resolve repeated bindings only once.
const decodeReleaseMemberLineage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadLineage),
);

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
        const matches = yield* Effect.forEach(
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
            }),
          { concurrency: 16 },
        );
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
          json_extract(t.payload_json, '$.branch') AS branch,
          (SELECT run_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
           ORDER BY ordinal DESC, run_id DESC LIMIT 1) AS runId
        FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL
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
  if (rows.length === 1) {
    const sole = rows[0]!;
    if (sole.threadId !== threadId || sole.runId !== runId || sole.branch !== branch)
      return yield* hold("Only the current owner can release its checkout and run.");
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

const captureSetupExtras = Effect.fn("WorktreeRelease.captureSetupExtras")(function* (cwd: string) {
  const admin = gitOutputLine(yield* readGit(cwd, ["rev-parse", "--absolute-git-dir"]));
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

const checkSavedTree = Effect.fn("WorktreeRelease.checkSavedTree")(function* (
  cwd: string,
  head: string,
  common: string,
  operation: "verify" | "resume" | "inspect" = "inspect",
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
  const tree = yield* readGit(cwd, ["ls-tree", "-rlz", head], { maxOutputBytes: 64 * 1024 * 1024 });
  const names: string[] = [];
  let bytes = 0;
  for (const item of tree.split("\0")) {
    if (!item) continue;
    // Git writes an empty directory for a gitlink. releaseHold checks it for hidden data.
    const entry =
      /^(?:(?:100644|100755|120000) blob [0-9a-f]+ +(\d+)|160000 commit [0-9a-f]+ +-)\t/.exec(item);
    if (!entry || item.includes("\uFFFD")) return "This checkout contains an unsupported path.";
    bytes += Math.ceil(Number(entry[1] ?? 0) / 4096) * 4096 + 4096;
    names.push(item.slice(item.indexOf("\t") + 1));
  }
  if (!names.length) return "The saved tree has no tracked files.";
  // When resuming, the project's index belongs to an unrelated branch.
  const dir =
    operation !== "inspect"
      ? yield* fs.makeTempDirectoryScoped({ prefix: "codeship-verify-" })
      : null;
  const indexFile = dir ? NodePath.join(dir, "index") : undefined;
  if (indexFile) yield* readGit(cwd, ["read-tree", head], { indexFile });
  const attributes = yield* readGit(
    cwd,
    ["check-attr", "--cached", "-z", "--stdin", "filter", "working-tree-encoding"],
    {
      stdin: names.join("\0") + "\0",
      maxOutputBytes: 64 * 1024 * 1024,
      ...(indexFile ? { indexFile } : {}),
    },
  );
  const values = attributes.split("\0");
  if (
    values.length !== names.length * 6 + 1 ||
    values.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset")
  )
    return "This checkout uses a content filter or a custom encoding.";
  if (operation !== "verify" || !dir || !indexFile) return null;
  // A successful status is not evidence that a partial clone can materialize its tree offline.
  const space = yield* Effect.promise(() => NodeFSP.statfs(dir).catch(() => null));
  if (!space || !Number.isSafeInteger(bytes) || space.bavail * space.bsize < bytes + 1024 ** 3)
    return "There is not enough temporary disk space to verify this checkout.";
  const trial = NodePath.join(dir, "tree");
  yield* fs.makeDirectory(trial);
  yield* readGit(cwd, ["checkout-index", "--all", "--prefix=" + trial + NodePath.sep], {
    indexFile,
  });
  yield* readGit(cwd, ["--work-tree=" + trial, "update-index", "--refresh"], { indexFile });
  yield* readGit(
    cwd,
    ["--work-tree=" + trial, "diff-files", "--no-ext-diff", "--no-textconv", "--quiet", "--"],
    { indexFile },
  );
  return null;
}, Effect.scoped);

export const inspectQueueCheckout = Effect.fn("WorktreeRelease.inspectQueueCheckout")(function* (
  cwd: string,
  branch: string,
) {
  const identity = yield* gitFileIdentity(NodePath.join(cwd, ".git"));
  const binding = (yield* readGit(cwd, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]))
    .trim()
    .split(/\r?\n/);
  const head = binding[0];
  if (binding.length !== 2 || !head || !oid.test(head) || binding[1] !== "refs/heads/" + branch)
    return null;
  return { identity, head };
});

export const restoreSavedWork = Effect.fn("WorktreeRelease.restoreSavedWork")(function* (
  request: ReleaseRequest,
  projectRoot: string,
  retry: boolean,
  reserve: Effect.Effect<boolean, WorktreeOwnershipError>,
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
  const anchors = yield* releaseAnchors(request, (args) => readGit(projectRoot, args));
  if (typeof anchors === "string") return yield* refuse(anchors);
  const branch = "refs/heads/" + request.branch;
  yield* readGit(projectRoot, ["check-ref-format", branch]);
  const actual = gitOutputLine(
    yield* readGit(projectRoot, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      branch,
    ]),
  );
  if (actual !== branch + "\0" + request.head + "\0")
    return yield* refuse(
      "The original branch moved or is missing. Its saved commit is still pinned.",
    );
  const hold =
    (yield* releaseRepositoryHold(request, projectRoot, common)) ??
    (yield* checkSavedTree(projectRoot, request.head, common, "resume"));
  if (hold) return yield* refuse(hold);
  if (yield* fs.exists(cwd)) {
    if (!retry) return yield* refuse("Another checkout occupies the saved path.");
  } else {
    if (!(yield* reserve)) return yield* refuse("The saved checkout changed. Refresh the queue.");
    yield* readGit(projectRoot, [
      "-c",
      "submodule.recurse=false",
      "worktree",
      "add",
      "--quiet",
      "--no-guess-remote",
      "--",
      cwd,
      request.branch,
    ]);
  }
  const live = yield* inspectQueueCheckout(cwd, request.branch);
  if (
    !live ||
    live.head !== request.head ||
    !(yield* worktreeRegistration(cwd, projectRoot)) ||
    (yield* worktreeStatus(cwd)) !== ""
  )
    return yield* refuse(
      "The recreated checkout does not match its saved commit. The pin is intact.",
    );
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
  save?: {
    projectRoot: string;
    projectId: NonNullable<ReleaseRequest["savedWork"]>["projectId"];
    generation: string;
    branch: string;
    head: string;
    identity: string;
  };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* releasePath(input.worktreePath);
  const identity = yield* gitFileIdentity(path.join(cwd, ".git"));
  yield* readGit(cwd, ["check-ref-format", input.durableRef]);
  const branchRef = gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"]));
  if (!branchRef.startsWith("refs/heads/") || branchRef === input.durableRef)
    return yield* new GitCommandError({
      operation: "WorktreeRelease.queue",
      command: "symbolic-ref",
      cwd,
      detail: "The durable ref must be separate from the worktree branch.",
    });
  const directory = path.join(input.stateDir, WORKTREE_RELEASE_DIRECTORY);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const branch = branchRef.slice("refs/heads/".length);
  const { family, linkedOwner } = input.dbPath
    ? yield* observeFamily(input.dbPath, cwd, input.threadId, input.runId, branch)
    : { family: undefined, linkedOwner: false };
  const branchBase = yield* readReleasedBranchBase(cwd, branch);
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
      family ||
      input.saveIgnored ||
      branch !== save.branch ||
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
    branchBase,
    durableRef: input.durableRef,
    ...(input.alsoDurable?.length ? { alsoDurable: input.alsoDurable } : {}),
    head,
    identity,
    ...(windowsSetupHost ? {} : { posixUmask: input.serverUmask ?? process.umask() }),
    ...(save || (yield* HostProcess.isWindows)
      ? { directoryIdentity: yield* checkoutDirectoryIdentity(cwd) }
      : {}),
  });
  const backups = yield* existingWorkspacePath(directory);
  const modes = yield* checkModes(request, backups).pipe(Effect.mapError(modeFailure(cwd)));
  const extras = input.saveIgnored
    ? null
    : yield* captureSetupExtras(cwd).pipe(
        // Without the setup baseline nothing is preserved, so ignored output keeps the checkout.
        Effect.catch((cause) =>
          Effect.logError("Setup output could not be captured for a worktree release", {
            cwd,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
  if (save && (modes || extras?.hasOtherIgnored))
    return yield* refuseSave("Keep this checkout. It has private files or custom permissions.");
  const capture: BackupCapture = {
    pending: Promise.resolve(),
    copies: [],
    allocatedBytes: 0,
  };
  let unpublished = true;
  const savedFiles =
    input.saveIgnored || extras?.records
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
                      try: async (signal) => {
                        await discardCopies(cwd, saved, capture.copies, signal);
                        await discardUnpublished(cwd, saved);
                      },
                      catch: releaseIoError("discard the unpublished backup", saved),
                    }),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("Retained unpublished worktree backup", {
                      threadId: input.threadId,
                      savedFiles: saved,
                      cause,
                    }),
                  ),
                )
              : Effect.void,
        )
      : undefined;
  if (savedFiles) {
    const records = extras?.records ?? (yield* worktreeStatus(cwd));
    if (!(yield* inspectIgnored(cwd, savedFiles, records, capture)))
      return yield* new BackupError({
        operation: "inventory",
        cause: new Error("Incomplete ignored file inventory"),
      });
  }
  const savedSetupCaches =
    savedFiles && extras?.caches.length
      ? {
          roots: extras.caches,
          digest: yield* checkSavedCaches(savedFiles, (signal) =>
            savedCacheDigest(savedFiles, extras.caches, signal),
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
    const trialHold = yield* checkSavedTree(cwd, approved.head, registration.common, "verify");
    if (trialHold) return yield* refuseSave(trialHold);
    const pin = yield* readGit(cwd, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)",
      approved.durableRef,
    ]);
    if (!pin)
      yield* readGit(cwd, [
        "update-ref",
        "--no-deref",
        approved.durableRef,
        approved.head,
        "0".repeat(approved.head.length),
      ]);
    const proof = yield* releaseAnchors(approved, (args) => readGit(cwd, args));
    if (typeof proof === "string") return yield* refuseSave(proof);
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
  | { readonly kind: "ok"; readonly bytes: Buffer }
  | { readonly kind: "too-large" }
  | { readonly kind: "not-regular" }
  | { readonly kind: "error"; readonly error: unknown };

const readRegularMetadataFile = Effect.fn("WorktreeRelease.readRegularMetadataFile")(function* (
  file: string,
  maxBytes: number,
): Effect.fn.Return<RegularMetadataRead> {
  return yield* Effect.tryPromise({
    try: async (): Promise<RegularMetadataRead> => {
      const before = await NodeFSP.lstat(file, { bigint: true });
      if (!before.isFile() || before.ino === 0n) return { kind: "not-regular" };
      if (before.size > BigInt(maxBytes)) return { kind: "too-large" };
      const expected = Number(before.size);
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const buffer = Buffer.alloc(expected + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile()) return { kind: "not-regular" };
        if (offset > maxBytes) return { kind: "too-large" };
        if (offset !== expected || !sameSetupFile(opened, before)) return { kind: "not-regular" };
        return { kind: "ok", bytes: buffer.subarray(0, expected) };
      } finally {
        await handle.close();
      }
    },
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
    ["log", "-z", "--no-walk=unsorted", "--format=%B", ...commits, "--"],
    { maxOutputBytes: 16 * 1024 * 1024 },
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
      gitOutputLine(yield* readGit(cwd, ["symbolic-ref", "HEAD"])) !== "refs/heads/" + branch ||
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
        const unverified = (error: unknown) =>
          refuse(
            `The original checkout's setup files could not be verified: ${failureText(error)}`,
          );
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
      if (
        saved &&
        !(yield* inspectIgnored(
          cwd,
          saved,
          records,
          "verify-original",
          idle,
          original.savedCopiesV1,
        ))
      )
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
  const repositoryHold = yield* releaseRepositoryHold(request, staged ? projectRoot : cwd, common);
  if (repositoryHold) return repositoryHold;
  const anchors =
    input.preflight && request.savedWork
      ? [request.head]
      : yield* releaseAnchors(request, readHistoryGit);
  if (typeof anchors === "string") return anchors;
  const holdsOnlyFolders = Effect.fnUntraced(function* (directory: string) {
    if (!(yield* lstatReleaseEntry(directory)).isDirectory()) return false;
    const entries = yield* fs.readDirectory(directory, { recursive: true });
    if (entries.length > 256) return false;
    for (const entry of entries)
      if (!(yield* lstatReleaseEntry(path.join(directory, entry))).isDirectory()) return false;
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
  for (const name of yield* fs.readDirectory(admin)) {
    if (
      ["HEAD", "index", "commondir", "gitdir"].includes(name) ||
      (staged && (name === "locked" || name === windowsRemovalPlanName))
    )
      continue;
    if (name === setupProofName) {
      const read = yield* Effect.result(readCheckoutSetupProof(cwd, admin, projectRoot));
      if (Result.isFailure(read))
        return failedCheckHold(
          "worktree setup metadata requires its owner",
          "reading worktree setup metadata",
          read.failure,
        );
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
      const read = yield* readRegularMetadataFile(file, 65);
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
      const read = yield* readRegularMetadataFile(file, 0);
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
      const read = yield* readRegularMetadataFile(file, 65);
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
      if (tips.size > 256) return "worktree history exceeds inspection limit";
      continue;
    }
    if (name === "COMMIT_EDITMSG") {
      const read = yield* readRegularMetadataFile(file, 4 * 1024 * 1024);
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
      if (!(yield* lstatReleaseEntry(file)).isDirectory()) return "worktree has private reflogs";
      const logs = yield* fs.readDirectory(file);
      for (const log of logs)
        if (log !== "HEAD" && (log !== "refs" || !(yield* holdsOnlyFolders(path.join(file, log)))))
          return "worktree has private reflogs";
      if (!logs.includes("HEAD")) continue;
      file = path.join(file, "HEAD");
    } else if (!["ORIG_HEAD", "FETCH_HEAD"].includes(name))
      return `worktree metadata ${name} requires its owner`;
    const stat = yield* lstatReleaseEntry(file);
    if (stat.size > 4 * 1024 * 1024 || !stat.isFile())
      return "worktree metadata exceeds inspection limit";
    const contents = yield* fs.readFileString(file);
    for (const line of contents.split(/\r?\n/).filter(Boolean)) {
      const hashes = name === "logs" ? line.split(" ", 2) : [line.split("\t")[0]!];
      if (name === "logs" && hashes.length !== 2) return "worktree history could not be inspected";
      for (const hash of hashes) {
        if (!oid.test(hash)) return "worktree history could not be inspected";
        if (!/^0+$/.test(hash)) {
          tips.add(hash);
          if (name !== "FETCH_HEAD") worktreeTips.add(hash);
        }
      }
      if (tips.size > 256) return "worktree history exceeds inspection limit";
    }
  }
  if ((yield* readHistoryGit(["rev-list", "--max-count=1", ...tips, "--not", ...anchors])).trim())
    return "worktree has commits outside the durable ref";
  if (
    commitMessage !== null &&
    !(yield* commitMessagePreserved(commitMessage, worktreeTips, readHistoryGit))
  )
    return "worktree contains an unpreserved commit message";
  return { setupProof };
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
      return failedCheckHold(SETUP_OUTPUT_HOLD, "verifying standard setup output", checked.failure);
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
  return yield* finalReleaseHold(request, projectRoot, {
    registration,
    index,
    backups: options.backups,
  });
});

export const finalReleaseHold = Effect.fn("WorktreeRelease.finalHold")(function* (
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
