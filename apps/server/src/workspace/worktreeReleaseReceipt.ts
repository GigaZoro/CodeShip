// @effect-diagnostics nodeBuiltinImport:off -- Receipt keys use the host path and on-disk spelling.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import {
  existingWorkspacePath,
  foldedWorkspacePath,
  resolveWorkspacePath,
} from "./workspaceLease.ts";
import { missingSetupPath, setupFileStamp } from "../../../../scripts/lib/worktree-setup-proof.ts";

export const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const durableRef = Schema.String.check(Schema.isPattern(/^refs\/(?:heads|remotes|archive)\//));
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
export const ReleaseRequest = Schema.Struct({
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
  durableRef,
  alsoDurable: Schema.optional(Schema.Array(durableRef)),
  savedFiles: Schema.optional(Schema.String),
  savedSetupExtras: Schema.optional(Schema.Literal(true)),
  requiresSetupProof: Schema.optional(Schema.Literal(true)),
  savedAllocatedBytes: Schema.optional(Schema.Number),
  head: Schema.String.check(Schema.isPattern(gitObjectIdPattern)),
  identity: Schema.String,
  directoryIdentity: Schema.optional(Schema.String),
});
export type ReleaseRequest = typeof ReleaseRequest.Type;
const requestJson = Schema.fromJsonString(ReleaseRequest);
export const validateRequest = Schema.decodeEffect(ReleaseRequest);
export const encodeRequest = Schema.encodeEffect(requestJson);
export const decodeReleaseRequest = Schema.decodeUnknownEffect(requestJson, {
  onExcessProperty: "error",
});
export const releaseDigest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
export const worktreeReleaseName = (cwd: string) => releaseDigest(cwd) + ".json";
export const releaseFile = (directory: string, cwd: string) =>
  NodePath.join(directory, worktreeReleaseName(cwd));

export class WorktreeReleaseReceiptError extends Schema.TaggedError<WorktreeReleaseReceiptError>()(
  "WorktreeReleaseReceiptError",
  { receipt: Schema.String },
) {
  override get message() {
    return `Cannot verify the worktree release receipt at ${this.receipt}. Inspect this marker and restore a valid receipt for this checkout before retrying.`;
  }
}

class WorktreeReleaseReceiptIoError extends Schema.TaggedError<WorktreeReleaseReceiptIoError>()(
  "WorktreeReleaseReceiptIoError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not inspect worktree release path: ${this.path}`;
  }
}

const inspectReleaseFile = Effect.fn("WorktreeRelease.inspectFile")(
  function* (file: string) {
    const contents = yield* Effect.tryPromise({
      try: async () => {
        const before = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
        if (!before) return null;
        if (!before.isFile() || before.ino === 0n || before.size > 1024n * 1024n) return undefined;
        const handle = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        try {
          const stamp = setupFileStamp(before);
          if (setupFileStamp(await handle.stat({ bigint: true })) !== stamp)
            throw new Error("Release receipt changed before reading");
          const buffer = Buffer.alloc(Number(before.size) + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          if (
            BigInt(bytesRead) !== before.size ||
            setupFileStamp(await NodeFSP.lstat(file, { bigint: true })) !== stamp
          )
            throw new Error("Release receipt changed while reading");
          const bytes = buffer.subarray(0, bytesRead);
          return NodeBuffer.isUtf8(bytes) ? bytes.toString("utf8") : undefined;
        } finally {
          await handle.close();
        }
      },
      catch: () => new WorktreeReleaseReceiptError({ receipt: file }),
    });
    if (contents == null) return contents;
    const request = yield* decodeReleaseRequest(contents).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return request && { contents, request };
  },
  Effect.timeout("5 seconds"),
  (effect, file) =>
    effect.pipe(Effect.mapError(() => new WorktreeReleaseReceiptError({ receipt: file }))),
);

export const readReleaseFile = Effect.fn("WorktreeRelease.readFile")(function* (
  file: string,
  expectedCheckout?: string,
) {
  const loaded = yield* inspectReleaseFile(file);
  if (
    loaded === undefined ||
    (loaded && expectedCheckout !== undefined && loaded.request.worktreePath !== expectedCheckout)
  )
    return yield* new WorktreeReleaseReceiptError({ receipt: file });
  return loaded;
});

export const releaseReceiptPath = (cwd: string) =>
  resolveWorkspacePath(NodePath.dirname(cwd)).pipe(
    Effect.timeout("5 seconds"),
    Effect.map((parent) => NodePath.join(parent, NodePath.basename(cwd))),
  );

export const releaseStages = [".restoring", ".releasing", ".released", ".setup"] as const;
export const reconcileReleaseSuffix = ".reconciling";
export const withdrawReleaseSuffix = ".withdrawing";
const releaseReservationStages = [
  "",
  ...releaseStages,
  reconcileReleaseSuffix,
  withdrawReleaseSuffix,
] as const;
export const pendingReleaseKey = (name: string) =>
  name.replace(/\.(releasing|reconciling|withdrawing)$/, "");

// A dangling symlink still occupies a candidate directory or receipt name.
export const directoryEntryExists = (target: string) =>
  Effect.tryPromise({
    try: async () => {
      try {
        await NodeFSP.lstat(target);
        return true;
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
        return false;
      }
    },
    catch: (cause) => new WorktreeReleaseReceiptIoError({ path: target, cause }),
  });

type Spelling = { path: string; folded: string };
let lastSpellings: { directory: string; byDigest: Map<string, Spelling> } | undefined;

const stageNames: ReadonlySet<string> = new Set(releaseReservationStages);
const markerBase = (name: string) => /^[a-f0-9]{64}\.json/.exec(name)?.[0];
const markerNames = (fs: FileSystem.FileSystem, directory: string) =>
  fs.readDirectory(directory).pipe(
    Effect.map((names) =>
      names
        .filter((name) => {
          const base = markerBase(name);
          return base !== undefined && stageNames.has(name.slice(base.length));
        })
        .toSorted(),
    ),
    Effect.timeout("5 seconds"),
  );
const sameNames = (before: readonly string[], after: readonly string[]) =>
  before.length === after.length && before.every((name, index) => after[index] === name);

const receiptStamp = (file: string) =>
  Effect.tryPromise({
    try: async () => setupFileStamp(await NodeFSP.lstat(file, { bigint: true })),
    catch: (cause) => new WorktreeReleaseReceiptIoError({ path: file, cause }),
  }).pipe(Effect.timeout("5 seconds"));

const flipCase = (value: string) =>
  [...value]
    .map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()))
    .join("");

// A released checkout no longer exists, so its own spellings cannot be compared. A lookup in its
// nearest existing folder shows whether that volume folds case: only then are two spellings one
// checkout. A volume that offers nothing to test is assumed to fold, which keeps the refusal.
const volumeFoldsCase = async (missing: string) => {
  for (let folder = NodePath.dirname(missing); ; folder = NodePath.dirname(folder)) {
    const found = await NodeFSP.stat(folder, { bigint: true }).catch(missingSetupPath);
    if (found?.isDirectory()) {
      // The iterator closes the folder when the loop ends or returns.
      for await (const entry of await NodeFSP.opendir(folder)) {
        const flipped = flipCase(entry.name);
        // A spelling that does not change back, such as "ı" to "I", names another entry even on a
        // volume that folds case.
        if (flipped === entry.name || flipCase(flipped) !== entry.name) continue;
        const name = NodePath.join(folder, entry.name);
        const one = await NodeFSP.lstat(name, { bigint: true }).catch(missingSetupPath);
        if (!one) continue;
        const other = await NodeFSP.lstat(NodePath.join(folder, flipped), { bigint: true }).catch(
          missingSetupPath,
        );
        if (other) return one.ino === 0n || (one.dev === other.dev && one.ino === other.ino);
        // An entry removed between the two lookups shows nothing about the volume.
        if (await NodeFSP.lstat(name, { bigint: true }).catch(missingSetupPath)) return false;
      }
    }
    if (NodePath.dirname(folder) === folder) return true;
  }
};

const sameCheckout = (canonical: string, original: string) =>
  Effect.tryPromise({
    try: async () => {
      const current = await NodeFSP.stat(canonical, { bigint: true }).catch(missingSetupPath);
      if (!current) return volumeFoldsCase(canonical);
      // Volumes without file numbers (FAT, exFAT, SMB shares) fold case.
      if (current.ino === 0n) return true;
      const prior = await NodeFSP.stat(original, { bigint: true }).catch(missingSetupPath);
      if (prior && (prior.ino === 0n || (current.dev === prior.dev && current.ino === prior.ino)))
        return true;
      // A removal between the two stats can make a single directory look like two spellings.
      const after = await NodeFSP.stat(canonical, { bigint: true }).catch(missingSetupPath);
      if (!after) return volumeFoldsCase(canonical);
      return setupFileStamp(current) !== setupFileStamp(after);
    },
    catch: (cause) => new WorktreeReleaseReceiptIoError({ path: canonical, cause }),
  }).pipe(Effect.timeout("5 seconds"));

export const findCaseVariantReleaseReceipt = Effect.fn("WorktreeRelease.findCaseVariantReceipt")(
  function* (
    fs: FileSystem.FileSystem,
    directory: string,
    canonical: string,
    stages: ReadonlyArray<string>,
  ) {
    const names = yield* markerNames(fs, directory);
    const prior = lastSpellings?.directory === directory ? lastSpellings.byDigest : undefined;
    const byDigest = new Map<string, Spelling>();
    const unresolved = new Map<string, string>();
    const folded = foldedWorkspacePath(canonical);
    let match: string | null = null;
    for (const name of names) {
      const base = markerBase(name)!;
      const file = NodePath.join(directory, name);
      // A validated digest binds its spelling across stage renames and in-place edits.
      let spelling = byDigest.get(base) ?? prior?.get(base);
      if (!spelling) {
        const stamp = yield* receiptStamp(file);
        const loaded = yield* inspectReleaseFile(file);
        if (!loaded || worktreeReleaseName(loaded.request.worktreePath) !== base) {
          // An undecodable marker can be repaired without changing its directory entry.
          unresolved.set(file, stamp);
          continue;
        }
        const path = loaded.request.worktreePath;
        spelling = { path, folded: foldedWorkspacePath(path) };
      }
      byDigest.set(base, spelling);
      if (
        spelling.folded === folded &&
        spelling.path !== canonical &&
        stages.includes(name.slice(base.length)) &&
        (yield* sameCheckout(canonical, spelling.path))
      )
        match = file;
    }
    lastSpellings = { directory, byDigest };
    if (match !== null) return match;
    if (!sameNames(names, yield* markerNames(fs, directory)))
      return yield* new WorktreeReleaseReceiptError({ receipt: directory });
    for (const [file, stamp] of unresolved)
      if ((yield* receiptStamp(file)) !== stamp)
        return yield* new WorktreeReleaseReceiptError({ receipt: file });
    return null;
  },
  (effect, _fs, directory) =>
    effect.pipe(
      Effect.mapError((error) =>
        error._tag === "WorktreeReleaseReceiptError"
          ? error
          : new WorktreeReleaseReceiptError({ receipt: directory }),
      ),
    ),
);

export const releaseReservesWorktree = Effect.fn("WorktreeRelease.releaseReservesWorktree")(
  function* (fs: FileSystem.FileSystem, directory: string, cwd: string) {
    if (!(yield* fs.exists(directory))) return false;
    const canonical = yield* releaseReceiptPath(cwd);
    const base = releaseFile(yield* existingWorkspacePath(directory), canonical);
    for (const stage of releaseReservationStages) {
      const file = base + stage;
      if (
        yield* readReleaseFile(file, canonical).pipe(
          Effect.map((loaded) => loaded !== null),
          Effect.orElseSucceed(() => true),
        )
      )
        return true;
    }
    return (
      (yield* findCaseVariantReleaseReceipt(fs, directory, canonical, releaseReservationStages)) !==
      null
    );
  },
);
