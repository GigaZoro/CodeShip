// @effect-diagnostics nodeBuiltinImport:off -- Canonical path hashing, boot epoch, and CLI SQLite access use host primitives.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import {
  WORKTREE_OWNERSHIP_SCHEMA_SQL,
  workspaceIdForPath,
} from "../persistence/CodeShipMigrations/078_WorktreeOwnership.ts";
import { foldedWorkspacePath, resolveWorkspacePath } from "./workspaceLease.ts";
import { SavedCopy } from "./worktreeBackup.ts";
import { trackedFiles } from "./worktreeModes.ts";
import { missingSetupPath, sameSetupFile } from "../../../../scripts/lib/worktree-setup-proof.ts";

export const CODESHIP_WORKTREE_OWNERS_V1 = "codeship_worktree_owners_v1" as const;

export const SAVED_WORK_PREFIX = "refs/archive/t3-saved/";
export const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const durableRefSchema = Schema.String.check(
  Schema.isPattern(/^refs\/(?:heads|remotes|archive)\//),
);
const ReleaseMember = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  projectId: ProjectId,
  lineage: OrchestrationV2AppThreadLineage,
});

export const decodeReleaseMemberRow = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...ReleaseMember.fields,
    lineage: Schema.fromJsonString(OrchestrationV2AppThreadLineage),
  }),
);

const baseBranchName = Schema.NonEmptyString.check(Schema.isPattern(/^[^-]/));
const releaseData = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  worktreePath: Schema.String,
  branch: Schema.String,
  family: Schema.optional(Schema.Array(ReleaseMember)),
  branchBase: Schema.optional(
    Schema.Struct({
      name: Schema.NullOr(baseBranchName),
      legacyName: Schema.optional(baseBranchName),
      ref: Schema.NullOr(
        Schema.NonEmptyString.check(Schema.isPattern(/^refs\/(?:heads|remotes)\//)),
      ),
    }),
  ),
  savedWork: Schema.optional(
    Schema.Struct({
      generation: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      projectId: ProjectId,
      common: Schema.NonEmptyString,
    }),
  ),
  durableRef: durableRefSchema,
  alsoDurable: Schema.optional(Schema.Array(durableRefSchema)),
  savedFiles: Schema.optional(Schema.String),
  savedCopiesV1: Schema.optional(Schema.Array(SavedCopy).check(Schema.isMinLength(1))),
  savedSetupExtras: Schema.optional(Schema.Literal(true)),
  savedSetupCaches: Schema.optional(
    Schema.Struct({
      roots: Schema.Array(Schema.String),
      digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    }),
  ),
  requiresSetupProof: Schema.optional(Schema.Literal(true)),
  savedAllocatedBytes: Schema.optional(Schema.Number),
  head: Schema.String.check(Schema.isPattern(gitObjectIdPattern)),
  identity: Schema.String,
  directoryIdentity: Schema.optional(Schema.String),
  posixUmask: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 }))),
  trackedModesV1: Schema.optional(
    Schema.Struct({
      common: Schema.NonEmptyString,
      admin: Schema.NonEmptyString,
      registration: Schema.NonEmptyString,
      files: trackedFiles.check(Schema.isMinLength(1)),
      binding: Schema.String,
    }),
  ),
}).check(
  Schema.makeFilter(
    ({ savedCopiesV1, savedFiles }) =>
      !savedCopiesV1 || !!savedFiles || "Independent copies require a backup directory.",
  ),
  Schema.makeFilter(({ identity, directoryIdentity }) => {
    if (directoryIdentity === undefined) return true;
    const scope = /^(v2|0|[1-9]\d*)\//.exec(identity)?.[0];
    return (
      (scope !== undefined && directoryIdentity.startsWith(scope)) ||
      "The checkout directory and Git pointer must have been recorded on the same volume."
    );
  }),
);
export const releaseDigest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const encodeReleaseData = Schema.encodeSync(Schema.fromJsonString(releaseData));
export const modeBinding = (request: typeof releaseData.Type) =>
  releaseDigest(
    encodeReleaseData({
      ...request,
      trackedModesV1: { ...request.trackedModesV1!, binding: "" },
    }),
  );
export const ReleaseRequest = releaseData.check(
  Schema.makeFilter((request) =>
    request.savedWork
      ? (request.durableRef ===
          SAVED_WORK_PREFIX + request.savedWork.generation + "/" + request.head &&
          !request.family &&
          (!request.savedFiles ||
            (request.savedSetupExtras && !!request.savedSetupCaches?.roots.length)) &&
          !request.alsoDurable &&
          !!request.directoryIdentity) ||
        "Invalid saved work receipt."
      : !request.durableRef.startsWith(SAVED_WORK_PREFIX) ||
        "Only the owning server can save work.",
  ),
  Schema.makeFilter(
    (request) =>
      !request.trackedModesV1 ||
      (!!request.directoryIdentity &&
        request.posixUmask !== undefined &&
        request.trackedModesV1.binding === modeBinding(request)) ||
      "Tracked permissions do not belong to this release.",
  ),
);
export type ReleaseRequest = typeof ReleaseRequest.Type;
const requestJsonSchema = Schema.fromJsonString(ReleaseRequest);
export const validateRequest = Schema.decodeEffect(ReleaseRequest);
export const encodeRequest = Schema.encodeEffect(requestJsonSchema);
export const decodeReleaseRequest = Schema.decodeUnknownEffect(requestJsonSchema, {
  onExcessProperty: "error",
});

export const worktreeReleaseName = (cwd: string) => workspaceIdForPath(cwd) + ".json";

export const releaseReceiptPath = (cwd: string) =>
  resolveWorkspacePath(NodePath.dirname(cwd)).pipe(
    Effect.timeout("5 seconds"),
    Effect.map((parent) => NodePath.join(parent, NodePath.basename(cwd))),
  );

const isEnotdirError = (cause: unknown): boolean =>
  cause instanceof Error &&
  "cause" in cause &&
  cause.cause instanceof Error &&
  "code" in cause.cause &&
  cause.cause.code === "ENOTDIR";

// When an external process replaces a parent directory with a regular file (ENOTDIR),
// resolve the deepest existing directory ancestor and rejoin the remaining segments so
// both server and CLI helpers still derive the canonical SQLite key.
const canonicalizeWorktreePath = (cwd: string) =>
  releaseReceiptPath(cwd).pipe(
    Effect.catchIf(isEnotdirError, () =>
      Effect.gen(function* () {
        const trailing: Array<string> = [];
        let cursor = cwd;
        while (true) {
          const parent = NodePath.dirname(cursor);
          if (parent === cursor) return cwd;
          trailing.unshift(NodePath.basename(cursor));
          const resolvedParent = yield* resolveWorkspacePath(parent).pipe(
            Effect.timeout("5 seconds"),
            Effect.catchIf(isEnotdirError, () => Effect.succeed(null)),
          );
          if (resolvedParent !== null) {
            return NodePath.join(resolvedParent, ...trailing);
          }
          cursor = parent;
        }
      }),
    ),
  );

const extractRawWorktreePath = (contents: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(contents);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "worktreePath" in parsed &&
      typeof parsed.worktreePath === "string" &&
      parsed.worktreePath.length > 0
    ) {
      return parsed.worktreePath;
    }
  } catch {
    // Non-JSON payload; preserve file on disk without a row.
  }
  return null;
};

export class WorktreeReleaseReceiptError extends Schema.TaggedError<WorktreeReleaseReceiptError>()(
  "WorktreeReleaseReceiptError",
  { receipt: Schema.String },
) {
  override get message() {
    return `Cannot verify the worktree release record for ${this.receipt}. Inspect this worktree and restore a valid record before retrying.`;
  }
}

export class WorktreeOwnershipError extends Schema.TaggedError<WorktreeOwnershipError>()(
  "WorktreeOwnershipError",
  {
    operation: Schema.String,
    worktreePath: Schema.optional(Schema.String),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.worktreePath
      ? `Worktree ownership ${this.operation} failed for ${this.worktreePath}: ${this.detail}`
      : `Worktree ownership ${this.operation} failed: ${this.detail}`;
  }
}

const isWorktreeOwnershipError = Schema.is(WorktreeOwnershipError);

export const directoryEntryExists = (target: string | undefined) => {
  if (typeof target !== "string" || target.length === 0) return Effect.succeed(false);
  return Effect.tryPromise({
    try: async () => {
      try {
        await NodeFSP.lstat(target);
        return true;
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
        return false;
      }
    },
    catch: (cause) =>
      new WorktreeOwnershipError({
        operation: "inspect-entry",
        worktreePath: target,
        detail: "Could not inspect path entry.",
        cause,
      }),
  });
};

export type WorkspaceKind = "worktree" | "project" | "scratch";
export type WorkspaceHeadState = "branch" | "detached" | "missing";
export type WorkspaceState = "active" | "releasing" | "quarantined" | "released";
export type ReleaseStage =
  | "queued"
  | "releasing"
  | "reconciling"
  | "withdrawing"
  | "released"
  | "restoring"
  | "setup";

export interface WorkspaceRow {
  readonly id: string;
  readonly canonicalPath: string;
  readonly foldedPath: string;
  readonly adminName: string | null;
  readonly workspaceKind: WorkspaceKind;
  readonly projectId: string | null;
  readonly branch: string | null;
  readonly headState: WorkspaceHeadState | null;
  readonly lastKnownHeadSha: string | null;
  readonly state: WorkspaceState;
  readonly releaseStage: ReleaseStage | null;
  readonly releaseEpoch: string | null;
  readonly durableRef: string | null;
  readonly requestJson: string | null;
  readonly holdReason: string | null;
  readonly queuedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PendingReleaseRow extends WorkspaceRow {
  readonly releaseGeneration: number;
}

const readPreviousRequest = Schema.decodeUnknownOption(requestJsonSchema, {
  onExcessProperty: "error",
});
const releaseInProgress = (workspace: WorkspaceRow, next: ReleaseRequest) => {
  if (workspace.releaseStage && workspace.durableRef?.startsWith(SAVED_WORK_PREFIX)) return true;
  if (workspace.state === "released" && workspace.releaseStage === "released") {
    // A later run can release the same checkout again after a finished ordinary release.
    const prior = Option.getOrUndefined(readPreviousRequest(workspace.requestJson));
    return (
      !prior ||
      !!prior.savedWork ||
      !!next.savedWork ||
      prior.threadId !== next.threadId ||
      prior.runId === next.runId ||
      prior.branch !== next.branch ||
      prior.identity !== next.identity
    );
  }
  return (
    workspace.state !== "active" ||
    (workspace.releaseStage !== null && workspace.releaseStage !== "queued")
  );
};

const busyRelease = (workspace: WorkspaceRow) =>
  new WorktreeOwnershipError({
    operation: "queueRelease",
    worktreePath: workspace.canonicalPath,
    detail: "This checkout already has a release or recovery in progress. Retry after it finishes.",
  });

export interface WorktreeOwnerRow {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly projectId: string | null;
  readonly createdAt: string;
}

export interface WorktreeBackupRow {
  readonly savedFiles: string;
  readonly workspaceId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly worktreePath: string | null;
  readonly savedAllocatedBytes: number | null;
  readonly requestJson: string | null;
  readonly createdAt: string;
}

interface RawWorkspaceRow {
  readonly id: string;
  readonly canonical_path: string;
  readonly folded_path: string;
  readonly admin_name: string | null;
  readonly workspace_kind: string;
  readonly project_id: string | null;
  readonly branch: string | null;
  readonly head_state: string | null;
  readonly last_known_head_sha: string | null;
  readonly state: string;
  readonly release_stage: string | null;
  readonly release_epoch: string | null;
  readonly durable_ref: string | null;
  readonly request_json: string | null;
  readonly hold_reason: string | null;
  readonly queued_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const mapWorkspaceRow = (row: RawWorkspaceRow): WorkspaceRow => ({
  id: row.id,
  canonicalPath: row.canonical_path,
  foldedPath: row.folded_path,
  adminName: row.admin_name,
  workspaceKind: (row.workspace_kind as WorkspaceKind) ?? "worktree",
  projectId: row.project_id,
  branch: row.branch,
  headState: (row.head_state as WorkspaceHeadState | null) ?? null,
  lastKnownHeadSha: row.last_known_head_sha,
  state: row.state as WorkspaceState,
  releaseStage: (row.release_stage as ReleaseStage | null) ?? null,
  releaseEpoch: row.release_epoch,
  durableRef: row.durable_ref,
  requestJson: row.request_json,
  holdReason: row.hold_reason,
  queuedAt: row.queued_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const makeServerBootEpoch = Effect.fn("WorktreeOwnershipStore.makeServerBootEpoch")(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  const bootSeconds = Math.round(nowMs / 1000 - NodeOS.uptime());
  return `${process.pid}.${bootSeconds}.${NodeCrypto.randomUUID()}`;
});

const flipCase = (value: string) =>
  [...value]
    .map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()))
    .join("");

const volumeFoldsCase = async (missing: string) => {
  for (let folder = NodePath.dirname(missing); ; folder = NodePath.dirname(folder)) {
    const found = await NodeFSP.stat(folder, { bigint: true }).catch(missingSetupPath);
    if (found?.isDirectory()) {
      for await (const entry of await NodeFSP.opendir(folder)) {
        const flipped = flipCase(entry.name);
        if (flipped === entry.name || flipCase(flipped) !== entry.name) continue;
        const name = NodePath.join(folder, entry.name);
        const one = await NodeFSP.lstat(name, { bigint: true }).catch(missingSetupPath);
        if (!one) continue;
        const other = await NodeFSP.lstat(NodePath.join(folder, flipped), { bigint: true }).catch(
          missingSetupPath,
        );
        if (other) return one.ino === 0n || (one.dev === other.dev && one.ino === other.ino);
        if (await NodeFSP.lstat(name, { bigint: true }).catch(missingSetupPath)) return false;
      }
    }
    if (NodePath.dirname(folder) === folder) return true;
  }
};

const sameCheckoutOnVolume = (canonical: string, original: string) =>
  Effect.tryPromise({
    try: async () => {
      const current = await NodeFSP.stat(canonical, { bigint: true }).catch(missingSetupPath);
      if (!current) return volumeFoldsCase(canonical);
      if (current.ino === 0n) return true;
      const prior = await NodeFSP.stat(original, { bigint: true }).catch(missingSetupPath);
      if (prior && (prior.ino === 0n || (current.dev === prior.dev && current.ino === prior.ino)))
        return true;
      const after = await NodeFSP.stat(canonical, { bigint: true }).catch(missingSetupPath);
      if (!after) return volumeFoldsCase(canonical);
      return !sameSetupFile(current, after);
    },
    catch: (cause) =>
      new WorktreeOwnershipError({
        operation: "compare-volume-case",
        worktreePath: canonical,
        detail: "Could not verify volume case folding.",
        cause,
      }),
  }).pipe(Effect.timeout("5 seconds"));

const isReservedWorkspace = (row: WorkspaceRow): boolean =>
  row.state !== "active" || row.releaseStage !== null;

// Per-worktree singleflight mutexes serialize in-process ownership transitions without
// colliding with workspaceLease's non-reentrant Git leases. Callers must never invoke
// store write methods from inside an outer SQLite transaction (lock order: mutex -> BEGIN IMMEDIATE).
const ownershipMutexes = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

const withWorktreeMutex = <A, E, R>(
  canonicalPath: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const key = foldedWorkspacePath(canonicalPath);
      let entry = ownershipMutexes.get(key);
      if (!entry) {
        entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        ownershipMutexes.set(key, entry);
      }
      entry.users += 1;
      const current = entry;
      return yield* restore(current.semaphore.withPermits(1)(effect)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            current.users -= 1;
            if (current.users === 0 && ownershipMutexes.get(key) === current) {
              ownershipMutexes.delete(key);
            }
          }),
        ),
      );
    }),
  );

const ownersFromRequest = (request: ReleaseRequest) => {
  if (request.family && request.family.length > 0) {
    return request.family.map((member) => ({
      threadId: member.threadId as string,
      runId: member.runId as string,
      projectId: member.projectId as string,
    }));
  }
  return [
    {
      threadId: request.threadId as string,
      runId: request.runId as string,
      projectId: null as string | null,
    },
  ];
};

const legacyStageMap: Readonly<
  Record<string, { readonly state: WorkspaceState; readonly releaseStage: ReleaseStage | null }>
> = {
  "": { state: "active", releaseStage: "queued" },
  ".releasing": { state: "quarantined", releaseStage: "releasing" },
  ".reconciling": { state: "active", releaseStage: "queued" },
  ".released": { state: "released", releaseStage: "released" },
  ".restoring": { state: "released", releaseStage: "restoring" },
  ".setup": { state: "active", releaseStage: "setup" },
  ".withdrawing": { state: "active", releaseStage: null },
};

const legacyStagePriority = (suffix: string): number => {
  switch (suffix) {
    case ".released":
      return 6;
    case ".restoring":
      return 5;
    case ".setup":
      return 4;
    case ".releasing":
      return 3;
    case ".reconciling":
      return 2;
    case "":
      return 1;
    default:
      return 0;
  }
};

const readUtf8ReceiptBounded = async (
  file: string,
): Promise<{ contents: string; mtimeMs: number } | null> => {
  const before = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
  if (!before || !before.isFile() || before.ino === 0n || before.size > 1024n * 1024n) return null;
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const buffer = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== before.size) return null;
    const bytes = buffer.subarray(0, bytesRead);
    if (!NodeBuffer.isUtf8(bytes)) return null;
    return { contents: bytes.toString("utf8"), mtimeMs: Number(before.mtimeMs) };
  } finally {
    await handle.close();
  }
};

const legacyQueueHoldSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      file: Schema.String,
      modifiedAt: Schema.Finite,
      worktreePath: Schema.NullOr(Schema.String),
      reason: Schema.String,
    }),
  ),
);
const decodeLegacyQueueHolds = Schema.decodeUnknownEffect(legacyQueueHoldSchema);

export interface WorktreeOwnershipStoreShape {
  readonly schemaVersion: typeof CODESHIP_WORKTREE_OWNERS_V1;
  readonly bootEpoch: string;
  readonly upsertWorkspace: (input: {
    readonly worktreePath: string;
    readonly adminName?: string | null;
    readonly workspaceKind?: WorkspaceKind;
    readonly projectId?: string | null;
    readonly branch?: string | null;
    readonly headState?: WorkspaceHeadState | null;
    readonly lastKnownHeadSha?: string | null;
  }) => Effect.Effect<WorkspaceRow, WorktreeOwnershipError>;
  readonly attachOwner: (input: {
    readonly worktreePath: string;
    readonly threadId: string;
    readonly runId?: string | null;
    readonly projectId?: string | null;
    readonly branch?: string | null;
    readonly adminName?: string | null;
    readonly workspaceKind?: WorkspaceKind;
    readonly headState?: WorkspaceHeadState | null;
    readonly lastKnownHeadSha?: string | null;
  }) => Effect.Effect<
    | { readonly attached: true; readonly workspace: WorkspaceRow }
    | { readonly attached: false; readonly reason: string; readonly workspace: WorkspaceRow },
    WorktreeOwnershipError
  >;
  readonly detachOwner: (input: {
    readonly worktreePath: string;
    readonly threadId: string;
  }) => Effect.Effect<{ readonly remainingOwners: number }, WorktreeOwnershipError>;
  readonly listOwners: (
    worktreePath: string,
  ) => Effect.Effect<ReadonlyArray<WorktreeOwnerRow>, WorktreeOwnershipError>;
  readonly getWorkspace: (
    worktreePath: string,
  ) => Effect.Effect<WorkspaceRow | null, WorktreeOwnershipError>;
  readonly findCaseVariantWorkspace: (
    worktreePath: string,
    stages?: ReadonlyArray<ReleaseStage>,
  ) => Effect.Effect<WorkspaceRow | null, WorktreeOwnershipError>;
  readonly isReserved: (worktreePath: string) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly queueRelease: (input: {
    readonly request: ReleaseRequest;
    readonly requestJson?: string;
    readonly adminName?: string | null;
    readonly queuedAt?: string;
  }) => Effect.Effect<WorkspaceRow, WorktreeOwnershipError>;
  readonly claimRelease: (input: {
    readonly worktreePath: string;
    readonly stage: "releasing" | "reconciling" | "withdrawing";
    readonly expectedRequestJson?: string | undefined;
    readonly allowedOwnerThreadIds?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<
    | { readonly claimed: true; readonly workspace: WorkspaceRow }
    | { readonly claimed: false; readonly reason: string },
    WorktreeOwnershipError
  >;
  readonly completeRelease: (input: {
    readonly worktreePath: string;
    readonly expectedRequestJson?: string | undefined;
  }) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly quarantineRelease: (input: {
    readonly worktreePath: string;
    readonly holdReason: string;
    readonly expectedRequestJson?: string | undefined;
  }) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly withdrawRelease: (input: {
    readonly worktreePath: string;
    readonly expectedRequestJson?: string | undefined;
  }) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly setReleaseStage: (input: {
    readonly worktreePath: string;
    readonly state: WorkspaceState;
    readonly releaseStage: ReleaseStage | null;
    readonly requestJson?: string | null | undefined;
    readonly holdReason?: string | null | undefined;
    readonly expectedRequestJson?: string | undefined;
  }) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly setHoldReason: (input: {
    readonly observed: PendingReleaseRow;
    readonly holdReason: string | null;
  }) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly listPendingReleases: () => Effect.Effect<
    ReadonlyArray<PendingReleaseRow>,
    WorktreeOwnershipError
  >;
  readonly rememberBackup: (
    request: ReleaseRequest,
  ) => Effect.Effect<boolean, WorktreeOwnershipError>;
  readonly listBackups: () => Effect.Effect<
    ReadonlyArray<WorktreeBackupRow>,
    WorktreeOwnershipError
  >;
  readonly reconcileStaleReleasing: () => Effect.Effect<
    { readonly reconciledCount: number; readonly workspaces: ReadonlyArray<WorkspaceRow> },
    WorktreeOwnershipError
  >;
  readonly syncLiveOwnersFromProjection: () => Effect.Effect<
    { readonly syncedOwners: number; readonly removedOwners: number },
    WorktreeOwnershipError
  >;
  readonly syncWorkspaceOwnersFromProjection: (
    worktreePath: string,
  ) => Effect.Effect<void, WorktreeOwnershipError>;
  readonly importLegacyReleaseReceipts: (
    stateDir: string,
  ) => Effect.Effect<
    { readonly importedCount: number; readonly deletedFiles: number; readonly skipped: boolean },
    WorktreeOwnershipError
  >;
  /** WorkspaceGuard's per-epoch recovery circuit breaker; null clears it. */
  readonly readRecoveryBreaker: (
    worktreePath: string,
  ) => Effect.Effect<string | null, WorktreeOwnershipError>;
  readonly writeRecoveryBreaker: (
    worktreePath: string,
    value: string | null,
  ) => Effect.Effect<void, WorktreeOwnershipError>;
}

export class WorktreeOwnershipStore extends Context.Service<
  WorktreeOwnershipStore,
  WorktreeOwnershipStoreShape
>()("t3/workspace/WorktreeOwnershipStore") {}

export const makeWorktreeOwnershipStore = Effect.fn("WorktreeOwnershipStore.make")(
  function* (options?: { readonly bootEpoch?: string }) {
    const sql = yield* SqlClient.SqlClient;
    const bootEpoch = options?.bootEpoch ?? (yield* makeServerBootEpoch());

    const nowIso = Clock.currentTimeMillis.pipe(
      Effect.map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms))),
    );

    const wrapSqlError = (operation: string, worktreePath?: string) => (cause: unknown) =>
      isWorktreeOwnershipError(cause)
        ? cause
        : new WorktreeOwnershipError({
            operation,
            ...(worktreePath !== undefined ? { worktreePath } : {}),
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          });

    const canonicalize = (worktreePath: string) =>
      canonicalizeWorktreePath(worktreePath).pipe(
        Effect.mapError(wrapSqlError("canonicalize", worktreePath)),
      );

    const selectWorkspaceByPath = (canonicalPath: string) =>
      sql<RawWorkspaceRow>`
        SELECT * FROM workspaces WHERE canonical_path = ${canonicalPath} LIMIT 1
      `.pipe(Effect.map((rows) => (rows[0] ? mapWorkspaceRow(rows[0]) : null)));

    const upsertWorkspace: WorktreeOwnershipStoreShape["upsertWorkspace"] = Effect.fn(
      "WorktreeOwnershipStore.upsertWorkspace",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      const foldedPath = foldedWorkspacePath(canonicalPath);
      const id = workspaceIdForPath(canonicalPath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              yield* sql`
                INSERT INTO workspaces (
                  id, canonical_path, folded_path, admin_name, workspace_kind,
                  project_id, branch, head_state, last_known_head_sha,
                  state, created_at, updated_at
                ) VALUES (
                  ${id}, ${canonicalPath}, ${foldedPath}, ${input.adminName ?? null},
                  ${input.workspaceKind ?? "worktree"}, ${input.projectId ?? null},
                  ${input.branch ?? null}, ${input.headState ?? null},
                  ${input.lastKnownHeadSha ?? null}, 'active', ${now}, ${now}
                )
                ON CONFLICT(canonical_path) DO UPDATE SET
                  folded_path = excluded.folded_path,
                  admin_name = COALESCE(excluded.admin_name, workspaces.admin_name),
                  workspace_kind = COALESCE(excluded.workspace_kind, workspaces.workspace_kind),
                  project_id = COALESCE(excluded.project_id, workspaces.project_id),
                  branch = COALESCE(excluded.branch, workspaces.branch),
                  head_state = COALESCE(excluded.head_state, workspaces.head_state),
                  last_known_head_sha = COALESCE(excluded.last_known_head_sha, workspaces.last_known_head_sha),
                  updated_at = excluded.updated_at
              `;
              const row = yield* selectWorkspaceByPath(canonicalPath);
              if (!row) {
                return yield* new WorktreeOwnershipError({
                  operation: "upsertWorkspace",
                  worktreePath: canonicalPath,
                  detail: "Workspace row missing after upsert.",
                });
              }
              return row;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("upsertWorkspace", canonicalPath))),
      );
    });

    const attachOwner: WorktreeOwnershipStoreShape["attachOwner"] = Effect.fn(
      "WorktreeOwnershipStore.attachOwner",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      const foldedPath = foldedWorkspacePath(canonicalPath);
      const id = workspaceIdForPath(canonicalPath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (existing?.durableRef?.startsWith(SAVED_WORK_PREFIX) && existing.releaseStage) {
                return {
                  attached: false as const,
                  reason: "Resume or cancel saved work before attaching a checkout.",
                  workspace: existing,
                };
              }
              if (
                existing &&
                (existing.state === "releasing" || existing.state === "quarantined")
              ) {
                return {
                  attached: false as const,
                  reason:
                    existing.state === "releasing"
                      ? `Worktree is currently releasing under epoch ${existing.releaseEpoch ?? "unknown"}.`
                      : `Worktree is quarantined: ${existing.holdReason ?? "interrupted removal requires recovery"}.`,
                  workspace: existing,
                };
              }
              yield* sql`
                INSERT INTO workspaces (
                  id, canonical_path, folded_path, admin_name, workspace_kind,
                  project_id, branch, head_state, last_known_head_sha,
                  state, release_stage, release_epoch, hold_reason, queued_at,
                  created_at, updated_at
                ) VALUES (
                  ${id}, ${canonicalPath}, ${foldedPath}, ${input.adminName ?? null},
                  ${input.workspaceKind ?? "worktree"}, ${input.projectId ?? null},
                  ${input.branch ?? null}, ${input.headState ?? null},
                  ${input.lastKnownHeadSha ?? null}, 'active', NULL, NULL, NULL, NULL,
                  ${now}, ${now}
                )
                ON CONFLICT(canonical_path) DO UPDATE SET
                  folded_path = excluded.folded_path,
                  admin_name = COALESCE(excluded.admin_name, workspaces.admin_name),
                  project_id = COALESCE(excluded.project_id, workspaces.project_id),
                  branch = COALESCE(excluded.branch, workspaces.branch),
                  head_state = COALESCE(excluded.head_state, workspaces.head_state),
                  last_known_head_sha = COALESCE(excluded.last_known_head_sha, workspaces.last_known_head_sha),
                  state = 'active',
                  release_stage = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.release_stage
                  END,
                  release_epoch = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.release_epoch
                  END,
                  durable_ref = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.durable_ref
                  END,
                  request_json = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.request_json
                  END,
                  hold_reason = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.hold_reason
                  END,
                  queued_at = CASE
                    WHEN workspaces.state = 'released' OR workspaces.release_stage = 'queued' THEN NULL
                    ELSE workspaces.queued_at
                  END,
                  updated_at = excluded.updated_at
              `;
              const workspace = (yield* selectWorkspaceByPath(canonicalPath))!;
              yield* sql`
                INSERT INTO worktree_owners (workspace_id, thread_id, run_id, project_id, created_at)
                VALUES (${workspace.id}, ${input.threadId}, ${input.runId ?? null}, ${input.projectId ?? null}, ${now})
                ON CONFLICT(workspace_id, thread_id) DO UPDATE SET
                  run_id = COALESCE(excluded.run_id, worktree_owners.run_id),
                  project_id = COALESCE(excluded.project_id, worktree_owners.project_id)
              `;
              return { attached: true as const, workspace };
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("attachOwner", canonicalPath))),
      );
    });

    const detachOwner: WorktreeOwnershipStoreShape["detachOwner"] = Effect.fn(
      "WorktreeOwnershipStore.detachOwner",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) return { remainingOwners: 0 };
              yield* sql`
                DELETE FROM worktree_owners
                WHERE workspace_id = ${existing.id} AND thread_id = ${input.threadId}
              `;
              const rows = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count FROM worktree_owners WHERE workspace_id = ${existing.id}
              `;
              return { remainingOwners: rows[0]?.count ?? 0 };
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("detachOwner", canonicalPath))),
      );
    });

    const listOwners: WorktreeOwnershipStoreShape["listOwners"] = Effect.fn(
      "WorktreeOwnershipStore.listOwners",
    )(function* (worktreePath) {
      const canonicalPath = yield* canonicalize(worktreePath);
      return yield* sql<{
        readonly workspace_id: string;
        readonly thread_id: string;
        readonly run_id: string | null;
        readonly project_id: string | null;
        readonly created_at: string;
      }>`
        SELECT o.workspace_id, o.thread_id, o.run_id, o.project_id, o.created_at
        FROM worktree_owners o
        INNER JOIN workspaces w ON w.id = o.workspace_id
        WHERE w.canonical_path = ${canonicalPath}
        ORDER BY o.thread_id
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            workspaceId: row.workspace_id,
            threadId: row.thread_id,
            runId: row.run_id,
            projectId: row.project_id,
            createdAt: row.created_at,
          })),
        ),
        Effect.mapError(wrapSqlError("listOwners", canonicalPath)),
      );
    });

    const getWorkspace: WorktreeOwnershipStoreShape["getWorkspace"] = Effect.fn(
      "WorktreeOwnershipStore.getWorkspace",
    )(function* (worktreePath) {
      const canonicalPath = yield* canonicalize(worktreePath);
      return yield* selectWorkspaceByPath(canonicalPath).pipe(
        Effect.mapError(wrapSqlError("getWorkspace", canonicalPath)),
      );
    });

    const findCaseVariantWorkspace: WorktreeOwnershipStoreShape["findCaseVariantWorkspace"] =
      Effect.fn("WorktreeOwnershipStore.findCaseVariantWorkspace")(
        function* (worktreePath, stages) {
          const canonicalPath = yield* canonicalize(worktreePath);
          const folded = foldedWorkspacePath(canonicalPath);
          const candidates = yield* sql<RawWorkspaceRow>`
          SELECT * FROM workspaces
          WHERE folded_path = ${folded}
            AND canonical_path <> ${canonicalPath}
            AND (state <> 'active' OR release_stage IS NOT NULL)
        `.pipe(Effect.mapError(wrapSqlError("findCaseVariantWorkspace", canonicalPath)));
          for (const raw of candidates) {
            const row = mapWorkspaceRow(raw);
            if (
              stages !== undefined &&
              (row.releaseStage === null || !stages.includes(row.releaseStage))
            ) {
              continue;
            }
            if (
              yield* sameCheckoutOnVolume(canonicalPath, row.canonicalPath).pipe(
                Effect.mapError(wrapSqlError("findCaseVariantWorkspace", canonicalPath)),
              )
            ) {
              return row;
            }
          }
          return null;
        },
      );

    const isReserved: WorktreeOwnershipStoreShape["isReserved"] = Effect.fn(
      "WorktreeOwnershipStore.isReserved",
    )(function* (worktreePath) {
      const exact = yield* getWorkspace(worktreePath);
      if (exact && isReservedWorkspace(exact)) return true;
      const variant = yield* findCaseVariantWorkspace(worktreePath);
      return variant !== null;
    });

    const insertBackupRow = Effect.fn("WorktreeOwnershipStore.insertBackupRow")(function* (
      request: ReleaseRequest,
      canonicalPath: string,
      requestJson: string,
      now: string,
    ) {
      if (!request.savedFiles) return false;
      const workspaceId = workspaceIdForPath(canonicalPath);
      const existing = yield* sql<{ readonly saved_files: string }>`
        SELECT saved_files FROM worktree_backups WHERE saved_files = ${request.savedFiles} LIMIT 1
      `;
      if (existing.length > 0) return false;
      yield* sql`
        INSERT OR IGNORE INTO worktree_backups (
          saved_files, workspace_id, thread_id, run_id, worktree_path,
          saved_allocated_bytes, request_json, created_at
        ) VALUES (
          ${request.savedFiles}, ${workspaceId}, ${request.threadId}, ${request.runId},
          ${canonicalPath}, ${request.savedAllocatedBytes ?? null}, ${requestJson}, ${now}
        )
      `;
      return true;
    });

    const queueRelease: WorktreeOwnershipStoreShape["queueRelease"] = Effect.fn(
      "WorktreeOwnershipStore.queueRelease",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.request.worktreePath);
      const foldedPath = foldedWorkspacePath(canonicalPath);
      const id = workspaceIdForPath(canonicalPath);
      const encoded =
        input.requestJson ??
        (yield* encodeRequest(input.request).pipe(
          Effect.mapError(wrapSqlError("queueRelease", canonicalPath)),
        ));
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (existing && releaseInProgress(existing, input.request)) {
                if (existing.requestJson === encoded) return existing;
                return yield* busyRelease(existing);
              }
              const queuedAt = input.queuedAt ?? now;
              const owners = ownersFromRequest(input.request);
              const projectId = owners.find((o) => o.projectId !== null)?.projectId ?? null;
              yield* sql`
                INSERT INTO workspaces (
                  id, canonical_path, folded_path, admin_name, workspace_kind,
                  project_id, branch, head_state, last_known_head_sha,
                  state, release_stage, release_epoch, durable_ref,
                  request_json, hold_reason, queued_at, created_at, updated_at
                ) VALUES (
                  ${id}, ${canonicalPath}, ${foldedPath}, ${input.adminName ?? null}, 'worktree',
                  ${projectId}, ${input.request.branch}, 'branch', ${input.request.head},
                  'active', 'queued', NULL, ${input.request.durableRef},
                  ${encoded}, NULL, ${queuedAt}, ${now}, ${now}
                )
                ON CONFLICT(canonical_path) DO UPDATE SET
                  folded_path = excluded.folded_path,
                  admin_name = COALESCE(excluded.admin_name, workspaces.admin_name),
                  project_id = COALESCE(excluded.project_id, workspaces.project_id),
                  branch = excluded.branch,
                  head_state = 'branch',
                  last_known_head_sha = excluded.last_known_head_sha,
                  state = 'active',
                  release_stage = 'queued',
                  release_epoch = NULL,
                  durable_ref = excluded.durable_ref,
                  request_json = excluded.request_json,
                  hold_reason = NULL,
                  queued_at = excluded.queued_at,
                  updated_at = excluded.updated_at
              `;
              const workspace = (yield* selectWorkspaceByPath(canonicalPath))!;
              yield* sql`DELETE FROM worktree_owners WHERE workspace_id = ${workspace.id} AND run_id IS NOT NULL`;
              for (const owner of owners) {
                yield* sql`
                  INSERT OR REPLACE INTO worktree_owners (
                    workspace_id, thread_id, run_id, project_id, created_at
                  ) VALUES (
                    ${workspace.id}, ${owner.threadId}, ${owner.runId}, ${owner.projectId}, ${now}
                  )
                `;
              }
              yield* insertBackupRow(input.request, canonicalPath, encoded, now);
              return workspace;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("queueRelease", canonicalPath))),
      );
    });

    const claimRelease: WorktreeOwnershipStoreShape["claimRelease"] = Effect.fn(
      "WorktreeOwnershipStore.claimRelease",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) {
                return { claimed: false as const, reason: "No release record found for worktree." };
              }
              if (
                input.expectedRequestJson !== undefined &&
                existing.requestJson !== input.expectedRequestJson
              ) {
                return {
                  claimed: false as const,
                  reason: "owner withdrew or replaced the release request",
                };
              }
              if (existing.state === "released") {
                return { claimed: false as const, reason: "Worktree is already released." };
              }
              if (existing.state === "releasing") {
                return {
                  claimed: false as const,
                  reason:
                    existing.releaseEpoch === bootEpoch
                      ? "Worktree release is already claimed."
                      : "Worktree release is held by another server boot epoch.",
                };
              }
              if (input.allowedOwnerThreadIds !== undefined) {
                const allowed = new Set(input.allowedOwnerThreadIds);
                const ownerRows = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM worktree_owners WHERE workspace_id = ${existing.id}
                `;
                const unapproved = ownerRows.find((row) => !allowed.has(row.thread_id));
                if (unapproved) {
                  return {
                    claimed: false as const,
                    reason: `Concurrent owner thread ${unapproved.thread_id} attached to worktree.`,
                  };
                }
              }
              yield* sql`
                UPDATE workspaces
                SET state = 'releasing',
                    release_stage = ${input.stage},
                    release_epoch = ${bootEpoch},
                    updated_at = ${now}
                WHERE id = ${existing.id}
              `;
              const updated = (yield* selectWorkspaceByPath(canonicalPath))!;
              return { claimed: true as const, workspace: updated };
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("claimRelease", canonicalPath))),
      );
    });

    const completeRelease: WorktreeOwnershipStoreShape["completeRelease"] = Effect.fn(
      "WorktreeOwnershipStore.completeRelease",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) return false;
              if (existing.state !== "releasing" || existing.releaseEpoch !== bootEpoch) {
                return false;
              }
              if (
                input.expectedRequestJson !== undefined &&
                existing.requestJson !== input.expectedRequestJson
              ) {
                return false;
              }
              yield* sql`
                UPDATE workspaces
                SET state = 'released',
                    release_stage = 'released',
                    last_known_head_sha = NULL,
                    release_epoch = NULL,
                    hold_reason = NULL,
                    updated_at = ${now}
                WHERE id = ${existing.id}
              `;
              return true;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("completeRelease", canonicalPath))),
      );
    });

    const quarantineRelease: WorktreeOwnershipStoreShape["quarantineRelease"] = Effect.fn(
      "WorktreeOwnershipStore.quarantineRelease",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) return false;
              if (existing.state !== "releasing" || existing.releaseEpoch !== bootEpoch) {
                return false;
              }
              if (
                input.expectedRequestJson !== undefined &&
                existing.requestJson !== input.expectedRequestJson
              ) {
                return false;
              }
              yield* sql`
                UPDATE workspaces
                SET state = 'quarantined',
                    release_epoch = NULL,
                    hold_reason = ${input.holdReason},
                    updated_at = ${now}
                WHERE id = ${existing.id}
              `;
              return true;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("quarantineRelease", canonicalPath))),
      );
    });

    const withdrawRelease: WorktreeOwnershipStoreShape["withdrawRelease"] = Effect.fn(
      "WorktreeOwnershipStore.withdrawRelease",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) return false;
              if (
                existing.state === "quarantined" ||
                existing.state === "released" ||
                (existing.state === "releasing" &&
                  !(existing.releaseEpoch === bootEpoch && existing.releaseStage === "withdrawing"))
              ) {
                return false;
              }
              if (
                input.expectedRequestJson !== undefined &&
                existing.requestJson !== input.expectedRequestJson
              ) {
                return false;
              }
              if (existing.requestJson) {
                const parsed = yield* decodeReleaseRequest(existing.requestJson).pipe(
                  Effect.orElseSucceed(() => undefined),
                );
                if (parsed)
                  yield* insertBackupRow(parsed, existing.canonicalPath, existing.requestJson, now);
              }
              yield* sql`
                UPDATE workspaces
                SET state = 'active',
                    release_stage = NULL,
                    release_epoch = NULL,
                    request_json = NULL,
                    hold_reason = NULL,
                    queued_at = NULL,
                    updated_at = ${now}
                WHERE id = ${existing.id}
              `;
              return true;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("withdrawRelease", canonicalPath))),
      );
    });

    const setReleaseStage: WorktreeOwnershipStoreShape["setReleaseStage"] = Effect.fn(
      "WorktreeOwnershipStore.setReleaseStage",
    )(function* (input) {
      const canonicalPath = yield* canonicalize(input.worktreePath);
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const existing = yield* selectWorkspaceByPath(canonicalPath);
              if (!existing) return false;
              if (
                input.expectedRequestJson !== undefined &&
                existing.requestJson !== input.expectedRequestJson
              ) {
                return false;
              }
              // A released checkout is gone and its receipt keeps the head; a stale one would steer recovery.
              const nextRequestJson =
                input.requestJson !== undefined ? input.requestJson : existing.requestJson;
              const nextHoldReason =
                input.holdReason !== undefined ? input.holdReason : existing.holdReason;
              yield* sql`
                UPDATE workspaces
                SET state = ${input.state},
                    release_stage = ${input.releaseStage},
                    last_known_head_sha = ${input.state === "released" ? null : existing.lastKnownHeadSha},
                    release_epoch = ${input.state === "releasing" ? bootEpoch : null},
                    request_json = ${nextRequestJson},
                    hold_reason = ${nextHoldReason},
                    queued_at = ${input.releaseStage === null ? null : existing.queuedAt},
                    updated_at = ${now}
                WHERE id = ${existing.id}
              `;
              return true;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("setReleaseStage", canonicalPath))),
      );
    });

    const setHoldReason: WorktreeOwnershipStoreShape["setHoldReason"] = Effect.fn(
      "WorktreeOwnershipStore.setHoldReason",
    )(function* ({ observed, holdReason }) {
      const { canonicalPath, requestJson, queuedAt, releaseGeneration } = observed;
      return yield* withWorktreeMutex(
        canonicalPath,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const updated = yield* sql<{ readonly id: string }>`
                UPDATE workspaces
                SET hold_reason = ${holdReason},
                    updated_at = ${now}
                WHERE canonical_path = ${canonicalPath}
                  AND release_generation = ${releaseGeneration}
                  AND request_json IS ${requestJson}
                  AND queued_at IS ${queuedAt}
                  AND (release_stage IN ('queued', 'releasing', 'reconciling', 'withdrawing') OR state = 'quarantined')
                RETURNING id
              `;
              return updated.length > 0;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("setHoldReason", canonicalPath))),
      );
    });

    const listPendingReleases: WorktreeOwnershipStoreShape["listPendingReleases"] = Effect.fn(
      "WorktreeOwnershipStore.listPendingReleases",
    )(function* () {
      return yield* sql<RawWorkspaceRow & { readonly release_generation: number }>`
        SELECT * FROM workspaces
        WHERE release_stage IN ('queued', 'releasing', 'reconciling', 'withdrawing')
           OR state = 'quarantined'
        ORDER BY COALESCE(queued_at, updated_at) ASC, id ASC
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            ...mapWorkspaceRow(row),
            releaseGeneration: row.release_generation,
          })),
        ),
        Effect.mapError(wrapSqlError("listPendingReleases")),
      );
    });

    const rememberBackup: WorktreeOwnershipStoreShape["rememberBackup"] = Effect.fn(
      "WorktreeOwnershipStore.rememberBackup",
    )(function* (request) {
      if (!request.savedFiles) return false;
      const canonicalPath = yield* canonicalize(request.worktreePath);
      const encoded = yield* encodeRequest(request).pipe(
        Effect.mapError(wrapSqlError("rememberBackup", canonicalPath)),
      );
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const now = yield* nowIso;
            return yield* insertBackupRow(request, canonicalPath, encoded, now);
          }),
        )
        .pipe(Effect.mapError(wrapSqlError("rememberBackup", canonicalPath)));
    });

    const listBackups: WorktreeOwnershipStoreShape["listBackups"] = Effect.fn(
      "WorktreeOwnershipStore.listBackups",
    )(function* () {
      return yield* sql<{
        readonly saved_files: string;
        readonly workspace_id: string | null;
        readonly thread_id: string | null;
        readonly run_id: string | null;
        readonly worktree_path: string | null;
        readonly saved_allocated_bytes: number | null;
        readonly request_json: string | null;
        readonly created_at: string;
      }>`
        SELECT saved_files, workspace_id, thread_id, run_id, worktree_path,
               saved_allocated_bytes, request_json, created_at
        FROM worktree_backups
        ORDER BY saved_files ASC
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            savedFiles: row.saved_files,
            workspaceId: row.workspace_id,
            threadId: row.thread_id,
            runId: row.run_id,
            worktreePath: row.worktree_path,
            savedAllocatedBytes: row.saved_allocated_bytes,
            requestJson: row.request_json,
            createdAt: row.created_at,
          })),
        ),
        Effect.mapError(wrapSqlError("listBackups")),
      );
    });

    const reconcileStaleReleasing: WorktreeOwnershipStoreShape["reconcileStaleReleasing"] =
      Effect.fn("WorktreeOwnershipStore.reconcileStaleReleasing")(function* () {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              const stale = yield* sql<RawWorkspaceRow>`
                SELECT * FROM workspaces
                WHERE state = 'releasing'
                  AND (release_epoch IS NULL OR release_epoch <> ${bootEpoch})
              `;
              const updated: Array<WorkspaceRow> = [];
              for (const raw of stale) {
                const row = mapWorkspaceRow(raw);
                if (row.releaseStage === "withdrawing") {
                  yield* sql`
                    UPDATE workspaces
                    SET state = 'active',
                        release_stage = NULL,
                        release_epoch = NULL,
                        request_json = NULL,
                        hold_reason = NULL,
                        queued_at = NULL,
                        updated_at = ${now}
                    WHERE id = ${row.id}
                  `;
                } else if (row.releaseStage === "reconciling") {
                  yield* sql`
                    UPDATE workspaces
                    SET state = 'active',
                        release_stage = 'queued',
                        release_epoch = NULL,
                        hold_reason = 'Recovered stale reconciling state from prior server boot epoch',
                        updated_at = ${now}
                    WHERE id = ${row.id}
                  `;
                } else {
                  yield* sql`
                    UPDATE workspaces
                    SET state = 'quarantined',
                        release_stage = 'releasing',
                        release_epoch = NULL,
                        hold_reason = 'Recovered stale releasing state from prior server boot epoch',
                        updated_at = ${now}
                    WHERE id = ${row.id}
                  `;
                }
                const next = yield* selectWorkspaceByPath(row.canonicalPath);
                if (next) updated.push(next);
              }
              return { reconciledCount: updated.length, workspaces: updated };
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("reconcileStaleReleasing")));
      });

    const syncLiveOwnersFromProjection: WorktreeOwnershipStoreShape["syncLiveOwnersFromProjection"] =
      Effect.fn("WorktreeOwnershipStore.syncLiveOwnersFromProjection")(function* () {
        const hasThreadsTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
        `.pipe(Effect.mapError(wrapSqlError("syncLiveOwnersFromProjection")));
        if (hasThreadsTable.length === 0) {
          return { syncedOwners: 0, removedOwners: 0 };
        }
        const liveThreads = yield* sql<{
          readonly thread_id: string;
          readonly project_id: string;
          readonly worktree_path: string;
          readonly branch: string | null;
          readonly created_at: string;
          readonly updated_at: string;
        }>`
          SELECT
            thread_id,
            project_id,
            json_extract(payload_json, '$.worktreePath') AS worktree_path,
            json_extract(payload_json, '$.branch') AS branch,
            created_at,
            updated_at
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
            AND json_extract(payload_json, '$.archivedAt') IS NULL
            AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
        `.pipe(Effect.mapError(wrapSqlError("syncLiveOwnersFromProjection")));

        const resolved = yield* Effect.forEach(
          liveThreads,
          (row) =>
            canonicalize(row.worktree_path).pipe(
              Effect.orElseSucceed(() => row.worktree_path),
              Effect.map((canonicalPath) => ({
                ...row,
                canonicalPath,
                workspaceId: workspaceIdForPath(canonicalPath),
                foldedPath: foldedWorkspacePath(canonicalPath),
              })),
            ),
          { concurrency: 8 },
        );

        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const liveKeys = new Set<string>();
              for (const row of resolved) {
                liveKeys.add(`${row.workspaceId}\0${row.thread_id}`);
                yield* sql`
                  INSERT INTO workspaces (
                    id, canonical_path, folded_path, workspace_kind, project_id, branch,
                    head_state, state, created_at, updated_at
                  ) VALUES (
                    ${row.workspaceId}, ${row.canonicalPath}, ${row.foldedPath}, 'worktree',
                    ${row.project_id}, ${row.branch},
                    ${row.branch !== null ? "branch" : "detached"},
                    'active', ${row.created_at}, ${row.updated_at}
                  )
                  ON CONFLICT(canonical_path) DO UPDATE SET
                    project_id = COALESCE(excluded.project_id, workspaces.project_id),
                    branch = COALESCE(excluded.branch, workspaces.branch),
                    updated_at = excluded.updated_at
                `;
                yield* sql`
                  INSERT OR IGNORE INTO worktree_owners (
                    workspace_id, thread_id, run_id, project_id, created_at
                  ) VALUES (
                    ${row.workspaceId}, ${row.thread_id}, NULL, ${row.project_id}, ${row.created_at}
                  )
                `;
              }
              const existingProjectionOwners = yield* sql<{
                readonly workspace_id: string;
                readonly thread_id: string;
              }>`
                SELECT workspace_id, thread_id
                FROM worktree_owners
                WHERE run_id IS NULL
              `;
              let removedOwners = 0;
              for (const owner of existingProjectionOwners) {
                if (!liveKeys.has(`${owner.workspace_id}\0${owner.thread_id}`)) {
                  yield* sql`
                    DELETE FROM worktree_owners
                    WHERE workspace_id = ${owner.workspace_id}
                      AND thread_id = ${owner.thread_id}
                      AND run_id IS NULL
                  `;
                  removedOwners += 1;
                }
              }
              return { syncedOwners: resolved.length, removedOwners };
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("syncLiveOwnersFromProjection")));
      });

    const syncWorkspaceOwnersFromProjection: WorktreeOwnershipStoreShape["syncWorkspaceOwnersFromProjection"] =
      Effect.fn("WorktreeOwnershipStore.syncWorkspaceOwnersFromProjection")(
        function* (worktreePath) {
          const canonicalPath = yield* canonicalize(worktreePath);
          const workspaceId = workspaceIdForPath(canonicalPath);
          const hasThreadsTable = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
          `.pipe(Effect.mapError(wrapSqlError("syncWorkspaceOwnersFromProjection", canonicalPath)));
          if (hasThreadsTable.length === 0) return;
          const candidateThreads = yield* sql<{
            readonly thread_id: string;
            readonly project_id: string;
            readonly worktree_path: string;
            readonly created_at: string;
          }>`
            SELECT
              thread_id,
              project_id,
              json_extract(payload_json, '$.worktreePath') AS worktree_path,
              created_at
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND json_valid(payload_json)
              AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
              AND json_extract(payload_json, '$.archivedAt') IS NULL
              AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
          `.pipe(Effect.mapError(wrapSqlError("syncWorkspaceOwnersFromProjection", canonicalPath)));
          const targetBase = NodePath.basename(canonicalPath).toLowerCase();
          const sameBaseCandidates = candidateThreads.filter(
            (row) => NodePath.basename(row.worktree_path).toLowerCase() === targetBase,
          );
          const unresolvedIds = new Set<string>();
          const resolvedCandidates = yield* Effect.forEach(
            sameBaseCandidates,
            (row) =>
              canonicalize(row.worktree_path).pipe(
                Effect.map((resolvedPath) => ({ ...row, resolvedPath })),
                Effect.catch(() => {
                  unresolvedIds.add(row.thread_id);
                  return Effect.succeed(null);
                }),
              ),
            { concurrency: 8 },
          );
          const liveThreads = resolvedCandidates.filter(
            (row): row is NonNullable<typeof row> =>
              row !== null && row.resolvedPath === canonicalPath,
          );
          yield* withWorktreeMutex(
            canonicalPath,
            sql
              .withTransaction(
                Effect.gen(function* () {
                  const existing = yield* selectWorkspaceByPath(canonicalPath);
                  if (!existing) return;
                  const liveIds = new Set(liveThreads.map((row) => row.thread_id));
                  const currentProjectionOwners = yield* sql<{ readonly thread_id: string }>`
                    SELECT thread_id FROM worktree_owners
                    WHERE workspace_id = ${workspaceId} AND run_id IS NULL
                  `;
                  for (const owner of currentProjectionOwners) {
                    if (!liveIds.has(owner.thread_id) && !unresolvedIds.has(owner.thread_id)) {
                      yield* sql`
                        DELETE FROM worktree_owners
                        WHERE workspace_id = ${workspaceId}
                          AND thread_id = ${owner.thread_id}
                          AND run_id IS NULL
                      `;
                    }
                  }
                  for (const row of liveThreads) {
                    yield* sql`
                      INSERT OR IGNORE INTO worktree_owners (
                        workspace_id, thread_id, run_id, project_id, created_at
                      ) VALUES (
                        ${workspaceId}, ${row.thread_id}, NULL, ${row.project_id}, ${row.created_at}
                      )
                    `;
                  }
                }),
              )
              .pipe(
                Effect.mapError(wrapSqlError("syncWorkspaceOwnersFromProjection", canonicalPath)),
              ),
          );
        },
      );

    const importLegacyReleaseReceipts: WorktreeOwnershipStoreShape["importLegacyReleaseReceipts"] =
      Effect.fn("WorktreeOwnershipStore.importLegacyReleaseReceipts")(function* (stateDir) {
        const already = yield* sql<{ readonly value: string }>`
          SELECT value FROM worktree_ownership_meta WHERE key = 'legacy_receipts_imported_at' LIMIT 1
        `.pipe(Effect.mapError(wrapSqlError("importLegacyReleaseReceipts")));
        if (already.length > 0) {
          return { importedCount: 0, deletedFiles: 0, skipped: true };
        }

        const directory = NodePath.join(stateDir, ServerConfig.WORKTREE_RELEASE_DIRECTORY);
        const dirExists = yield* directoryEntryExists(directory);
        if (!dirExists) {
          const now = yield* nowIso;
          yield* sql`
            INSERT OR REPLACE INTO worktree_ownership_meta (key, value, updated_at)
            VALUES ('legacy_receipts_imported_at', ${now}, ${now})
          `.pipe(Effect.mapError(wrapSqlError("importLegacyReleaseReceipts")));
          return { importedCount: 0, deletedFiles: 0, skipped: false };
        }

        const entries = yield* Effect.tryPromise({
          try: () => NodeFSP.readdir(directory),
          catch: wrapSqlError("importLegacyReleaseReceipts", directory),
        });

        const holdByFile = new Map<string, string>();
        if (entries.includes("queue-status.json")) {
          const rawHolds = yield* Effect.tryPromise({
            try: () => readUtf8ReceiptBounded(NodePath.join(directory, "queue-status.json")),
            catch: wrapSqlError("importLegacyReleaseReceipts", directory),
          });
          if (rawHolds) {
            const holds = yield* decodeLegacyQueueHolds(rawHolds.contents).pipe(
              Effect.orElseSucceed(() => []),
            );
            for (const hold of holds) holdByFile.set(hold.file, hold.reason);
          }
        }

        const filesToDelete: Array<string> = [];
        if (entries.includes("queue-status.json")) {
          filesToDelete.push(NodePath.join(directory, "queue-status.json"));
        }

        const byWorkspacePath = new Map<
          string,
          {
            readonly priority: number;
            readonly state: WorkspaceState;
            readonly releaseStage: ReleaseStage | null;
            readonly request: ReleaseRequest;
            readonly contents: string;
            readonly holdReason: string | null;
            readonly queuedAt: string;
            readonly canonicalPath: string;
          }
        >();
        const corruptQuarantines: Array<{
          readonly canonicalPath: string;
          readonly releaseStage: ReleaseStage;
          readonly contents: string;
          readonly queuedAt: string;
        }> = [];
        const backupRequests: Array<{
          readonly request: ReleaseRequest;
          readonly contents: string;
        }> = [];

        const receiptPattern =
          /^([a-f0-9]{64}\.json)((?:\.(?:releasing|released|reconciling|withdrawing|restoring|setup))?)$/;
        const withdrawnPattern =
          /^[a-f0-9]{64}\.json\.releasing\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.withdrawn$/;
        const backupIndexPattern = /^saved-[a-zA-Z0-9_-]+\.json$/;

        for (const name of entries) {
          const fullPath = NodePath.join(directory, name);
          if (withdrawnPattern.test(name)) {
            const loaded = yield* Effect.tryPromise({
              try: () => readUtf8ReceiptBounded(fullPath),
              catch: wrapSqlError("importLegacyReleaseReceipts", fullPath),
            });
            const parsed = loaded
              ? yield* decodeReleaseRequest(loaded.contents).pipe(
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined;
            if (!loaded || !parsed) {
              yield* Effect.logWarning(
                "Preserved undecodable legacy withdrawn worktree receipt during import",
                { file: fullPath },
              );
              continue;
            }
            if (parsed.savedFiles) {
              backupRequests.push({ request: parsed, contents: loaded.contents });
            }
            filesToDelete.push(fullPath);
            continue;
          }
          if (backupIndexPattern.test(name)) {
            const loaded = yield* Effect.tryPromise({
              try: () => readUtf8ReceiptBounded(fullPath),
              catch: wrapSqlError("importLegacyReleaseReceipts", fullPath),
            });
            const parsed = loaded
              ? yield* decodeReleaseRequest(loaded.contents).pipe(
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined;
            if (!loaded || !parsed) {
              yield* Effect.logWarning(
                "Preserved undecodable legacy worktree backup index during import",
                { file: fullPath },
              );
              continue;
            }
            if (parsed.savedFiles) {
              backupRequests.push({ request: parsed, contents: loaded.contents });
            }
            filesToDelete.push(fullPath);
            continue;
          }
          const match = receiptPattern.exec(name);
          if (!match) continue;
          const suffix = match[2]!;
          const stageInfo = legacyStageMap[suffix];
          if (!stageInfo) continue;
          const loaded = yield* Effect.tryPromise({
            try: () => readUtf8ReceiptBounded(fullPath),
            catch: wrapSqlError("importLegacyReleaseReceipts", fullPath),
          });
          if (!loaded) {
            yield* Effect.logWarning(
              "Preserved unreadable legacy worktree release receipt during import",
              { file: fullPath },
            );
            continue;
          }
          const parsed = yield* decodeReleaseRequest(loaded.contents).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (!parsed) {
            yield* Effect.logWarning(
              "Preserved corrupt legacy worktree release receipt during import",
              { file: fullPath },
            );
            const rawPath = extractRawWorktreePath(loaded.contents);
            if (rawPath !== null && stageInfo.releaseStage !== null) {
              const canonicalCorrupt = yield* canonicalize(rawPath).pipe(
                Effect.orElseSucceed(() => rawPath),
              );
              corruptQuarantines.push({
                canonicalPath: canonicalCorrupt,
                releaseStage: stageInfo.releaseStage,
                contents: loaded.contents,
                queuedAt: DateTime.formatIso(DateTime.makeUnsafe(loaded.mtimeMs)),
              });
            }
            continue;
          }
          filesToDelete.push(fullPath);
          if (parsed.savedFiles) {
            backupRequests.push({ request: parsed, contents: loaded.contents });
          }
          if (stageInfo.releaseStage === null) continue;
          const canonicalPath = yield* canonicalize(parsed.worktreePath).pipe(
            Effect.orElseSucceed(() => parsed.worktreePath),
          );
          const priority = legacyStagePriority(suffix);
          const existing = byWorkspacePath.get(canonicalPath);
          if (!existing || priority > existing.priority) {
            byWorkspacePath.set(canonicalPath, {
              priority,
              state: stageInfo.state,
              releaseStage: stageInfo.releaseStage,
              request: parsed,
              contents: loaded.contents,
              holdReason: holdByFile.get(name) ?? null,
              queuedAt: DateTime.formatIso(DateTime.makeUnsafe(loaded.mtimeMs)),
              canonicalPath,
            });
          }
        }

        const resolvedEntries = [...byWorkspacePath.values()];

        const resolvedBackups = yield* Effect.forEach(
          backupRequests,
          (backup) =>
            canonicalize(backup.request.worktreePath).pipe(
              Effect.orElseSucceed(() => backup.request.worktreePath),
              Effect.map((canonicalPath) => ({ ...backup, canonicalPath })),
            ),
          { concurrency: 8 },
        );

        const importedCount = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = yield* nowIso;
              let count = 0;
              for (const entry of resolvedEntries) {
                const canonicalPath = entry.canonicalPath;
                const foldedPath = foldedWorkspacePath(canonicalPath);
                const id = workspaceIdForPath(canonicalPath);
                const owners = ownersFromRequest(entry.request);
                const projectId = owners.find((o) => o.projectId !== null)?.projectId ?? null;
                yield* sql`
                  INSERT INTO workspaces (
                    id, canonical_path, folded_path, admin_name, workspace_kind,
                    project_id, branch, head_state, last_known_head_sha,
                    state, release_stage, release_epoch, durable_ref,
                    request_json, hold_reason, queued_at, created_at, updated_at
                  ) VALUES (
                    ${id}, ${canonicalPath}, ${foldedPath}, NULL, 'worktree',
                    ${projectId}, ${entry.request.branch}, 'branch', ${entry.request.head},
                    ${entry.state}, ${entry.releaseStage}, NULL, ${entry.request.durableRef},
                    ${entry.contents}, ${entry.holdReason}, ${entry.queuedAt}, ${now}, ${now}
                  )
                  ON CONFLICT(canonical_path) DO UPDATE SET
                    folded_path = excluded.folded_path,
                    project_id = COALESCE(excluded.project_id, workspaces.project_id),
                    branch = COALESCE(excluded.branch, workspaces.branch),
                    head_state = COALESCE(excluded.head_state, workspaces.head_state),
                    last_known_head_sha = COALESCE(excluded.last_known_head_sha, workspaces.last_known_head_sha),
                    state = excluded.state,
                    release_stage = excluded.release_stage,
                    release_epoch = NULL,
                    durable_ref = excluded.durable_ref,
                    request_json = excluded.request_json,
                    hold_reason = excluded.hold_reason,
                    queued_at = excluded.queued_at,
                    updated_at = excluded.updated_at
                  WHERE workspaces.release_stage IS NULL AND workspaces.state = 'active'
                `;
                const changed = yield* sql<{
                  readonly changed: number;
                }>`SELECT changes() AS changed`;
                if ((changed[0]?.changed ?? 0) > 0) {
                  for (const owner of owners) {
                    yield* sql`
                      INSERT OR IGNORE INTO worktree_owners (
                        workspace_id, thread_id, run_id, project_id, created_at
                      ) VALUES (
                        ${id}, ${owner.threadId}, ${owner.runId}, ${owner.projectId}, ${now}
                      )
                    `;
                  }
                  count += 1;
                }
              }
              for (const corrupt of corruptQuarantines) {
                if (byWorkspacePath.has(corrupt.canonicalPath)) continue;
                const foldedPath = foldedWorkspacePath(corrupt.canonicalPath);
                const id = workspaceIdForPath(corrupt.canonicalPath);
                yield* sql`
                  INSERT INTO workspaces (
                    id, canonical_path, folded_path, admin_name, workspace_kind,
                    state, release_stage, release_epoch,
                    request_json, hold_reason, queued_at, created_at, updated_at
                  ) VALUES (
                    ${id}, ${corrupt.canonicalPath}, ${foldedPath}, NULL, 'worktree',
                    'quarantined', ${corrupt.releaseStage}, NULL,
                    ${corrupt.contents},
                    'Corrupt or unrecognized legacy release receipt preserved during import',
                    ${corrupt.queuedAt}, ${now}, ${now}
                  )
                  ON CONFLICT(canonical_path) DO UPDATE SET
                    state = 'quarantined',
                    release_stage = excluded.release_stage,
                    release_epoch = NULL,
                    request_json = excluded.request_json,
                    hold_reason = excluded.hold_reason,
                    queued_at = excluded.queued_at,
                    updated_at = excluded.updated_at
                  WHERE workspaces.release_stage IS NULL AND workspaces.state = 'active'
                `;
              }
              for (const backup of resolvedBackups) {
                yield* insertBackupRow(backup.request, backup.canonicalPath, backup.contents, now);
              }
              yield* sql`
                INSERT OR REPLACE INTO worktree_ownership_meta (key, value, updated_at)
                VALUES ('legacy_receipts_imported_at', ${now}, ${now})
              `;
              return count;
            }),
          )
          .pipe(Effect.mapError(wrapSqlError("importLegacyReleaseReceipts")));

        let deletedFiles = 0;
        for (const file of filesToDelete) {
          const removed = yield* Effect.tryPromise({
            try: async () => {
              await NodeFSP.rm(file, { force: true });
              return true;
            },
            catch: wrapSqlError("importLegacyReleaseReceipts", file),
          }).pipe(Effect.orElseSucceed(() => false));
          if (removed) deletedFiles += 1;
        }

        return { importedCount, deletedFiles, skipped: false };
      });

    const recoveryBreakerKey = (worktreePath: string) =>
      canonicalize(worktreePath).pipe(
        Effect.map(
          (canonicalPath) => `workspace_recovery_breaker:${workspaceIdForPath(canonicalPath)}`,
        ),
      );
    const readRecoveryBreaker: WorktreeOwnershipStoreShape["readRecoveryBreaker"] = Effect.fn(
      "WorktreeOwnershipStore.readRecoveryBreaker",
    )(function* (worktreePath) {
      const key = yield* recoveryBreakerKey(worktreePath);
      const rows = yield* sql<{ readonly value: string }>`
        SELECT value FROM worktree_ownership_meta WHERE key = ${key} LIMIT 1
      `.pipe(Effect.mapError(wrapSqlError("readRecoveryBreaker", worktreePath)));
      return rows[0]?.value ?? null;
    });
    const writeRecoveryBreaker: WorktreeOwnershipStoreShape["writeRecoveryBreaker"] = Effect.fn(
      "WorktreeOwnershipStore.writeRecoveryBreaker",
    )(function* (worktreePath, value) {
      const key = yield* recoveryBreakerKey(worktreePath);
      const now = yield* nowIso;
      yield* (
        value === null
          ? sql`DELETE FROM worktree_ownership_meta WHERE key = ${key}`
          : sql`
              INSERT OR REPLACE INTO worktree_ownership_meta (key, value, updated_at)
              VALUES (${key}, ${value}, ${now})
            `
      ).pipe(Effect.mapError(wrapSqlError("writeRecoveryBreaker", worktreePath)));
    });

    return {
      schemaVersion: CODESHIP_WORKTREE_OWNERS_V1,
      bootEpoch,
      upsertWorkspace,
      attachOwner,
      detachOwner,
      listOwners,
      getWorkspace,
      findCaseVariantWorkspace,
      isReserved,
      queueRelease,
      claimRelease,
      completeRelease,
      quarantineRelease,
      withdrawRelease,
      setReleaseStage,
      setHoldReason,
      listPendingReleases,
      rememberBackup,
      listBackups,
      reconcileStaleReleasing,
      syncLiveOwnersFromProjection,
      syncWorkspaceOwnersFromProjection,
      importLegacyReleaseReceipts,
      readRecoveryBreaker,
      writeRecoveryBreaker,
    } satisfies WorktreeOwnershipStoreShape;
  },
);

export const layer = Layer.effect(
  WorktreeOwnershipStore,
  Effect.gen(function* () {
    const store = yield* makeWorktreeOwnershipStore();
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    if (Option.isSome(config)) {
      yield* store.importLegacyReleaseReceipts(config.value.stateDir).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to import legacy worktree release receipts on startup", {
            error,
          }),
        ),
      );
    }
    yield* store
      .reconcileStaleReleasing()
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to reconcile stale releasing worktrees on startup", { error }),
        ),
      );
    yield* store
      .syncLiveOwnersFromProjection()
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to sync live worktree owners on startup", { error }),
        ),
      );
    return store;
  }),
);

const ensureStandaloneSchema = (db: NodeSqlite.DatabaseSync) => {
  for (const statement of WORKTREE_OWNERSHIP_SCHEMA_SQL) {
    db.exec(statement);
  }
};

const withStandaloneDb = <A>(
  dbPath: string,
  options: { readonly readOnly?: boolean },
  fn: (db: NodeSqlite.DatabaseSync) => A,
): Effect.Effect<A, WorktreeOwnershipError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: options.readOnly === true });
        db.exec("PRAGMA busy_timeout = 5000;");
        db.exec("PRAGMA foreign_keys = ON;");
        if (!options.readOnly) {
          ensureStandaloneSchema(db);
        }
        return db;
      },
      catch: (cause) =>
        new WorktreeOwnershipError({
          operation: "open-standalone-db",
          worktreePath: dbPath,
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    }),
    (db) =>
      Effect.try({
        try: () => fn(db),
        catch: (cause) =>
          new WorktreeOwnershipError({
            operation: "query-standalone-db",
            worktreePath: dbPath,
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }),
    (db) => Effect.sync(() => db.close()),
  );

export const queueReleaseInDatabase = Effect.fn("WorktreeOwnershipStore.queueReleaseInDatabase")(
  function* (dbPath: string, request: ReleaseRequest, requestJson: string) {
    if (!(yield* directoryEntryExists(dbPath))) {
      return yield* new WorktreeOwnershipError({
        operation: "queueReleaseInDatabase",
        worktreePath: dbPath,
        detail: "Database file does not exist.",
      });
    }
    const canonicalPath = yield* canonicalizeWorktreePath(request.worktreePath).pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeOwnershipError({
            operation: "queueReleaseInDatabase",
            worktreePath: request.worktreePath,
            detail: "Could not resolve canonical worktree path.",
            cause,
          }),
      ),
    );
    const foldedPath = foldedWorkspacePath(canonicalPath);
    const id = workspaceIdForPath(canonicalPath);
    const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const owners = ownersFromRequest(request);
    const projectId = owners.find((o) => o.projectId !== null)?.projectId ?? null;

    return yield* withStandaloneDb(dbPath, { readOnly: false }, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const previous = db
          .prepare("SELECT * FROM workspaces WHERE canonical_path = ?")
          .get(canonicalPath) as unknown as RawWorkspaceRow | undefined;
        if (previous) {
          const workspace = mapWorkspaceRow(previous);
          if (releaseInProgress(workspace, request)) {
            if (workspace.requestJson !== requestJson) throw busyRelease(workspace);
            db.exec("COMMIT");
            return workspace;
          }
        }
        db.prepare(`
          INSERT INTO workspaces (
            id, canonical_path, folded_path, admin_name, workspace_kind,
            project_id, branch, head_state, last_known_head_sha,
            state, release_stage, release_epoch, durable_ref,
            request_json, hold_reason, queued_at, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, 'worktree', ?, ?, 'branch', ?, 'active', 'queued', NULL, ?, ?, NULL, ?, ?, ?)
          ON CONFLICT(canonical_path) DO UPDATE SET
            folded_path = excluded.folded_path,
            project_id = COALESCE(excluded.project_id, workspaces.project_id),
            branch = excluded.branch,
            head_state = 'branch',
            last_known_head_sha = excluded.last_known_head_sha,
            state = 'active',
            release_stage = 'queued',
            release_epoch = NULL,
            durable_ref = excluded.durable_ref,
            request_json = excluded.request_json,
            hold_reason = NULL,
            queued_at = excluded.queued_at,
            updated_at = excluded.updated_at
        `).run(
          id,
          canonicalPath,
          foldedPath,
          projectId,
          request.branch,
          request.head,
          request.durableRef,
          requestJson,
          now,
          now,
          now,
        );

        const row = db
          .prepare("SELECT * FROM workspaces WHERE canonical_path = ? LIMIT 1")
          .get(canonicalPath) as unknown as RawWorkspaceRow;

        db.prepare("DELETE FROM worktree_owners WHERE workspace_id = ? AND run_id IS NOT NULL").run(
          row.id,
        );
        const insertOwner = db.prepare(`
          INSERT OR REPLACE INTO worktree_owners (workspace_id, thread_id, run_id, project_id, created_at)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const owner of owners) {
          insertOwner.run(row.id, owner.threadId, owner.runId, owner.projectId, now);
        }
        if (request.savedFiles) {
          db.prepare(`
            INSERT OR IGNORE INTO worktree_backups (
              saved_files, workspace_id, thread_id, run_id, worktree_path,
              saved_allocated_bytes, request_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            request.savedFiles,
            row.id,
            request.threadId,
            request.runId,
            canonicalPath,
            request.savedAllocatedBytes ?? null,
            requestJson,
            now,
          );
        }
        db.exec("COMMIT");
        return mapWorkspaceRow(row);
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original write failure.
        }
        throw error;
      }
    });
  },
);

export const listPendingReleasesInDatabase = Effect.fn(
  "WorktreeOwnershipStore.listPendingReleasesInDatabase",
)(function* (dbPath: string) {
  if (!(yield* directoryEntryExists(dbPath))) return [];
  return yield* withStandaloneDb(dbPath, { readOnly: true }, (db) => {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
      .get();
    if (!hasTable) return [];
    const rows = db
      .prepare(`
        SELECT * FROM workspaces
        WHERE release_stage IN ('queued', 'releasing', 'reconciling', 'withdrawing')
           OR state = 'quarantined'
        ORDER BY COALESCE(queued_at, updated_at) ASC, id ASC
      `)
      .all() as unknown as Array<RawWorkspaceRow>;
    return rows.map(mapWorkspaceRow);
  });
});

export const listBackupsInDatabase = Effect.fn("WorktreeOwnershipStore.listBackupsInDatabase")(
  function* (dbPath: string) {
    if (!(yield* directoryEntryExists(dbPath))) return [];
    return yield* withStandaloneDb(dbPath, { readOnly: true }, (db) => {
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_backups'")
        .get();
      if (!hasTable) return [];
      const rows = db
        .prepare(`
          SELECT saved_files, workspace_id, thread_id, run_id, worktree_path,
                 saved_allocated_bytes, request_json, created_at
          FROM worktree_backups
          ORDER BY saved_files ASC
        `)
        .all() as unknown as Array<{
        readonly saved_files: string;
        readonly workspace_id: string | null;
        readonly thread_id: string | null;
        readonly run_id: string | null;
        readonly worktree_path: string | null;
        readonly saved_allocated_bytes: number | null;
        readonly request_json: string | null;
        readonly created_at: string;
      }>;
      return rows.map((row) => ({
        savedFiles: row.saved_files,
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        runId: row.run_id,
        worktreePath: row.worktree_path,
        savedAllocatedBytes: row.saved_allocated_bytes,
        requestJson: row.request_json,
        createdAt: row.created_at,
      }));
    });
  },
);

export const isWorktreeReservedInDatabase = Effect.fn(
  "WorktreeOwnershipStore.isWorktreeReservedInDatabase",
)(function* (dbPath: string, worktreePath: string) {
  if (!(yield* directoryEntryExists(dbPath))) return false;
  const canonicalPath = yield* canonicalizeWorktreePath(worktreePath).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeOwnershipError({
          operation: "isWorktreeReservedInDatabase",
          worktreePath,
          detail: "Could not resolve canonical worktree path.",
          cause,
        }),
    ),
  );
  const foldedPath = foldedWorkspacePath(canonicalPath);
  const rows = yield* withStandaloneDb(dbPath, { readOnly: true }, (db) => {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
      .get();
    if (!hasTable) return [] as Array<RawWorkspaceRow>;
    return db
      .prepare(`
        SELECT * FROM workspaces
        WHERE (canonical_path = ? OR folded_path = ?)
          AND (state <> 'active' OR release_stage IS NOT NULL)
      `)
      .all(canonicalPath, foldedPath) as unknown as Array<RawWorkspaceRow>;
  });
  for (const raw of rows) {
    const row = mapWorkspaceRow(raw);
    if (row.canonicalPath === canonicalPath) return true;
    if (yield* sameCheckoutOnVolume(canonicalPath, row.canonicalPath)) return true;
  }
  return false;
});

export const getWorkspaceInDatabase = Effect.fn("WorktreeOwnershipStore.getWorkspaceInDatabase")(
  function* (dbPath: string, worktreePath: string) {
    if (!(yield* directoryEntryExists(dbPath))) return null;
    const canonicalPath = yield* canonicalizeWorktreePath(worktreePath).pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeOwnershipError({
            operation: "getWorkspaceInDatabase",
            worktreePath,
            detail: "Could not resolve canonical worktree path.",
            cause,
          }),
      ),
    );
    return yield* withStandaloneDb(dbPath, { readOnly: true }, (db) => {
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
        .get();
      if (!hasTable) return null;
      const row = db
        .prepare("SELECT * FROM workspaces WHERE canonical_path = ? LIMIT 1")
        .get(canonicalPath) as unknown as RawWorkspaceRow | undefined;
      return row ? mapWorkspaceRow(row) : null;
    });
  },
);

export const findCaseVariantWorkspaceInDatabase = Effect.fn(
  "WorktreeOwnershipStore.findCaseVariantWorkspaceInDatabase",
)(function* (dbPath: string, worktreePath: string, stages?: ReadonlyArray<ReleaseStage>) {
  if (!(yield* directoryEntryExists(dbPath))) return null;
  const canonicalPath = yield* canonicalizeWorktreePath(worktreePath).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeOwnershipError({
          operation: "findCaseVariantWorkspaceInDatabase",
          worktreePath,
          detail: "Could not resolve canonical worktree path.",
          cause,
        }),
    ),
  );
  const foldedPath = foldedWorkspacePath(canonicalPath);
  const rows = yield* withStandaloneDb(dbPath, { readOnly: true }, (db) => {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'")
      .get();
    if (!hasTable) return [] as Array<RawWorkspaceRow>;
    return db
      .prepare(`
        SELECT * FROM workspaces
        WHERE folded_path = ?
          AND canonical_path <> ?
          AND (state <> 'active' OR release_stage IS NOT NULL)
      `)
      .all(foldedPath, canonicalPath) as unknown as Array<RawWorkspaceRow>;
  });
  for (const raw of rows) {
    const row = mapWorkspaceRow(raw);
    if (stages !== undefined && (row.releaseStage === null || !stages.includes(row.releaseStage))) {
      continue;
    }
    if (yield* sameCheckoutOnVolume(canonicalPath, row.canonicalPath)) return row;
  }
  return null;
});

export const rememberBackupInDatabase = Effect.fn(
  "WorktreeOwnershipStore.rememberBackupInDatabase",
)(function* (dbPath: string, request: ReleaseRequest) {
  const savedFiles = request.savedFiles;
  if (!savedFiles) return false;
  if (!(yield* directoryEntryExists(dbPath))) {
    return yield* new WorktreeOwnershipError({
      operation: "rememberBackupInDatabase",
      worktreePath: dbPath,
      detail: "Database file does not exist.",
    });
  }
  const canonicalPath = yield* canonicalizeWorktreePath(request.worktreePath).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeOwnershipError({
          operation: "rememberBackupInDatabase",
          worktreePath: request.worktreePath,
          detail: "Could not resolve canonical worktree path.",
          cause,
        }),
    ),
  );
  const encoded = yield* encodeRequest(request).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeOwnershipError({
          operation: "rememberBackupInDatabase",
          worktreePath: canonicalPath,
          detail: "Could not encode backup request.",
          cause,
        }),
    ),
  );
  const workspaceId = workspaceIdForPath(canonicalPath);
  const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* withStandaloneDb(dbPath, { readOnly: false }, (db) => {
    const existing = db
      .prepare("SELECT saved_files FROM worktree_backups WHERE saved_files = ? LIMIT 1")
      .get(savedFiles);
    if (existing) return false;
    db.prepare(`
      INSERT OR IGNORE INTO worktree_backups (
        saved_files, workspace_id, thread_id, run_id, worktree_path,
        saved_allocated_bytes, request_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      savedFiles,
      workspaceId,
      request.threadId,
      request.runId,
      canonicalPath,
      request.savedAllocatedBytes ?? null,
      encoded,
      now,
    );
    return true;
  });
});

export const setReleaseStageInDatabase = Effect.fn(
  "WorktreeOwnershipStore.setReleaseStageInDatabase",
)(function* (
  dbPath: string,
  input: {
    readonly worktreePath: string;
    readonly state: WorkspaceState;
    readonly releaseStage: ReleaseStage | null;
    readonly requestJson?: string | null | undefined;
    readonly holdReason?: string | null | undefined;
    readonly expectedRequestJson?: string | undefined;
  },
) {
  if (!(yield* directoryEntryExists(dbPath))) return false;
  const canonicalPath = yield* canonicalizeWorktreePath(input.worktreePath).pipe(
    Effect.mapError(
      (cause) =>
        new WorktreeOwnershipError({
          operation: "setReleaseStageInDatabase",
          worktreePath: input.worktreePath,
          detail: "Could not resolve canonical worktree path.",
          cause,
        }),
    ),
  );
  const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  return yield* withWorktreeMutex(
    canonicalPath,
    withStandaloneDb(dbPath, { readOnly: false }, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = db
          .prepare("SELECT * FROM workspaces WHERE canonical_path = ? LIMIT 1")
          .get(canonicalPath) as unknown as RawWorkspaceRow | undefined;
        if (!existing) {
          db.exec("COMMIT");
          return false;
        }
        if (
          input.expectedRequestJson !== undefined &&
          existing.request_json !== input.expectedRequestJson
        ) {
          db.exec("COMMIT");
          return false;
        }
        const nextRequestJson =
          input.requestJson !== undefined ? input.requestJson : existing.request_json;
        const nextHoldReason =
          input.holdReason !== undefined ? input.holdReason : existing.hold_reason;
        db.prepare(`
          UPDATE workspaces
          SET state = ?,
              release_stage = ?,
              last_known_head_sha = ?,
              release_epoch = NULL,
              request_json = ?,
              hold_reason = ?,
              queued_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          input.state,
          input.releaseStage,
          input.state === "released" ? null : existing.last_known_head_sha,
          nextRequestJson,
          nextHoldReason,
          input.releaseStage === null ? null : existing.queued_at,
          now,
          existing.id,
        );
        db.exec("COMMIT");
        return true;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve original write failure.
        }
        throw error;
      }
    }),
  );
});
