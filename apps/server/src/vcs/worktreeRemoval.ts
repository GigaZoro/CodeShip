// @effect-diagnostics-next-line nodeBuiltinImport:off -- lstat must inspect junctions without following them.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Opening a replaced metadata file must not follow links or block on a pipe.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Hardlink aliases change ctime when unlinked.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Staging paths use the checkout's native spelling.
import * as NodePath from "node:path";
import { GitCommandError } from "@t3tools/contracts/git";
import { gitOutputLine } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  checkWindowsWorktreeFiles,
  windowsSetupHost,
} from "../../../../scripts/lib/windows-worktree-files.ts";
import {
  filesystemIdentity,
  matchesFilesystemIdentity,
} from "../../../../scripts/lib/worktree-identity.ts";
import {
  missingSetupPath,
  readSetupProof,
  sameSetupFile,
  setupProofName,
} from "../../../../scripts/lib/worktree-setup-proof.ts";

import { folderHoldersOf, formatFolderHolders } from "../process/windowsFolderHolders.ts";
import { matchesSavedCaches } from "../workspace/setupCacheBackup.ts";
import { verifyCopies, verifySavedPair, type SavedCopy } from "../workspace/worktreeBackup.ts";
import { existingWorkspacePath } from "../workspace/workspaceLease.ts";
import { gitObjectIdPattern, type ReleaseRequest } from "../workspace/WorktreeOwnershipStore.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeEmptyDirectory } from "./removeEmptyDirectory.ts";
import { deleteInspectedCheckout, inspectCheckout } from "./worktreeDeletion.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;
const MAX_REMOVAL_ENTRIES = 2_000_000;
const MAX_REMOVAL_PLAN_BYTES = 256 * 1024 * 1024;
export const windowsRemovalPlanName = "t3-removal-plan-v1";

class WorktreeRemovalIoError extends Schema.TaggedError<WorktreeRemovalIoError>()(
  "WorktreeRemovalIoError",
  { operation: Schema.String, path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Worktree removal could not ${this.operation} at ${this.path}.`;
  }
}

const removalIoError = (operation: string, target: string) => (cause: unknown) =>
  new WorktreeRemovalIoError({ operation, path: target, cause });
const WINDOWS_REMOVAL_STAGE_SUFFIX = ".t3-removing";

export const windowsRemovalStage = (worktreePath: string, identity?: string) =>
  identity === undefined
    ? worktreePath + WINDOWS_REMOVAL_STAGE_SUFFIX
    : `${worktreePath}${WINDOWS_REMOVAL_STAGE_SUFFIX}-${NodeCrypto.createHash("sha256").update(identity).digest("hex").slice(0, 12)}`;

export const windowsRemovalStages = (
  worktreePath: string,
  identity?: string,
): ReadonlyArray<string> =>
  identity === undefined
    ? [windowsRemovalStage(worktreePath)]
    : [windowsRemovalStage(worktreePath, identity), windowsRemovalStage(worktreePath)];

export const listWindowsRemovalStages = Effect.fn("WorktreeRemoval.listStages")(function* (
  worktreePath: string,
) {
  const parent = NodePath.dirname(worktreePath);
  const base = NodePath.basename(worktreePath);
  const legacy = (base + WINDOWS_REMOVAL_STAGE_SUFFIX).toLowerCase();
  const scopedPrefix = (base + WINDOWS_REMOVAL_STAGE_SUFFIX + "-").toLowerCase();
  const entries = yield* Effect.tryPromise({
    try: async () => {
      try {
        return await NodeFSP.readdir(parent);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
    },
    catch: removalIoError("list stages", parent),
  }).pipe(Effect.orElseSucceed(() => null));
  if (entries === null) return null;
  const matches: string[] = [];
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (
      lower === legacy ||
      (lower.startsWith(scopedPrefix) && /^[0-9a-f]{12}$/.test(lower.slice(scopedPrefix.length)))
    ) {
      matches.push(NodePath.join(parent, entry));
    }
  }
  return matches;
});

export const maxWorktreeMetadataBytes = 4 * 1024 * 1024;

const sameEntry = (left: NodeFS.BigIntStats, right: NodeFS.BigIntStats) =>
  sameSetupFile(left, right) && left.mtimeNs === right.mtimeNs;

// An open file can stay unchanged while Git replaces its directory or the path to it.
export class WorktreeMetadata {
  readonly #observed = new Map<string, NodeFS.BigIntStats>();

  async observe(path: string, kind: "file" | "directory") {
    const stat = await NodeFSP.lstat(path, { bigint: true });
    if (stat.ino === 0n || !(kind === "file" ? stat.isFile() : stat.isDirectory())) return false;
    const previous = this.#observed.get(path);
    if (previous) return sameEntry(previous, stat);
    this.#observed.set(path, stat);
    return true;
  }

  // Git may write other files in the folder during the read. A scan of several files has to end with
  // `unchanged`, which refuses those too.
  async readRegularMetadataFile(file: string, maxBytes: number) {
    const parent = NodePath.dirname(file);
    if (!(await this.observe(parent, "directory")) || !(await this.observe(file, "file")))
      return { kind: "not-regular" } as const;
    const before = this.#observed.get(file)!;
    if (before.size > BigInt(maxBytes)) return { kind: "too-large" } as const;
    const expected = Number(before.size);
    const handle = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!sameEntry(await handle.stat({ bigint: true }), before))
        return { kind: "not-regular" } as const;
      const buffer = Buffer.alloc(expected + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) return { kind: "too-large" } as const;
      if (
        offset !== expected ||
        !sameEntry(await handle.stat({ bigint: true }), before) ||
        !sameEntry(await NodeFSP.lstat(file, { bigint: true }), before)
      )
        return { kind: "not-regular" } as const;
      return { kind: "ok", bytes: buffer.subarray(0, expected) } as const;
    } finally {
      await handle.close();
    }
  }

  async unchanged() {
    for (const [file, before] of this.#observed) {
      if (!sameEntry(await NodeFSP.lstat(file, { bigint: true }), before)) return false;
    }
    return true;
  }
}

export function readWorktreeTips(bytes: Buffer, name: string) {
  const tips = new Set<string>();
  for (const line of bytes.toString("utf8").split(/\r?\n/)) {
    if (!line) continue;
    const hashes = name === "logs" ? line.split(" ", 2) : line.split("\t", 1);
    if (name === "logs" && hashes.length !== 2) return null;
    for (const hash of hashes) {
      if (!gitObjectIdPattern.test(hash)) return null;
      if (!/^0+$/.test(hash)) tips.add(hash);
    }
  }
  return tips;
}

// A name and a SHA can both be reused. The original Git pointer and reflog inode bind this
// control to one app checkout, while later appends to that same reflog are expected.
export const disposableBranchControl = Effect.fn("WorktreeRemoval.disposableBranchControl")(
  function* (common: string, branch: string, owner: string, identity: string) {
    if (branch.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) return null;
    const log = NodePath.join(common, "logs", "refs", "heads", branch);
    return yield* Effect.tryPromise({
      try: async () => {
        const metadata = new WorktreeMetadata();
        let parent = common;
        for (const part of ["logs", "refs", "heads", ...branch.split("/").slice(0, -1)]) {
          parent = NodePath.join(parent, part);
          if (!(await metadata.observe(parent, "directory").catch(missingSetupPath))) return null;
        }
        const before = await NodeFSP.lstat(log, { bigint: true }).catch(missingSetupPath);
        if (!before?.isFile() || !before.birthtimeNs) return null;
        const read = await metadata.readRegularMetadataFile(log, maxWorktreeMetadataBytes);
        if (read.kind !== "ok" || !sameEntry(before, await NodeFSP.lstat(log, { bigint: true })))
          return null;
        const tips = readWorktreeTips(read.bytes, "logs");
        const first = read.bytes.toString("utf8").split("\n", 1)[0]!;
        const [old, created] = first.split(" ", 2);
        if (!tips || !created || !tips.has(created) || old !== "0".repeat(created.length))
          return null;
        const id = NodeCrypto.createHash("sha256")
          .update(
            [owner, identity, String(before.ino), String(before.birthtimeNs), first].join("\0"),
          )
          .digest("hex");
        return { ref: "refs/t3/disposable/" + id, created, tips, metadata };
      },
      catch: removalIoError("check disposable branch provenance", log),
    });
  },
);

export function savedGcLogPath(common: string, bytes: Buffer) {
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return NodePath.join(common, `t3-worktree-gc-${digest}.log`);
}

export async function preserveGcLog(common: string, bytes: Buffer) {
  const copy = savedGcLogPath(common, bytes);
  try {
    await NodeFSP.writeFile(copy, bytes, { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

// Git omits the registration id from worktree list and skips its normal clean-index
// check if the checkout is gone. A basename alone never identifies the right index.
export const missingWorktreeRegistration = (common: string, target: string) =>
  Effect.tryPromise({
    try: async () => {
      const registrations = NodePath.join(common, "worktrees");
      const pointer = NodePath.join(target, ".git");
      for (const entry of await NodeFSP.readdir(registrations, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const admin = NodePath.join(registrations, entry.name);
        const metadata = new WorktreeMetadata();
        if (!(await metadata.observe(admin, "directory").catch(missingSetupPath))) continue;
        const file = NodePath.join(admin, "gitdir");
        const pointerFile = await metadata
          .readRegularMetadataFile(file, 64 * 1024)
          .catch(missingSetupPath);
        if (pointerFile?.kind !== "ok") continue;
        const back = gitOutputLine(pointerFile.bytes.toString("utf8"));
        if (NodePath.relative(NodePath.resolve(admin, back), pointer) !== "") continue;
        const names = await NodeFSP.readdir(admin, { withFileTypes: true });
        const regular = new Set(names.filter((item) => item.isFile()).map((item) => item.name));
        if (!["HEAD", "gitdir", "commondir", "index"].every((name) => regular.has(name)))
          return null;
        const commonFile = await metadata.readRegularMetadataFile(
          NodePath.join(admin, "commondir"),
          64 * 1024,
        );
        if (commonFile.kind !== "ok") return null;
        const dir = gitOutputLine(commonFile.bytes.toString("utf8"));
        if (NodePath.relative(NodePath.resolve(admin, dir), common) !== "") return null;
        const tips = new Set<string>();
        let commitMessage: Buffer | undefined;
        let autoMergeTree: string | undefined;
        for (const item of names) {
          const { name } = item;
          let path = NodePath.join(admin, name);
          if (
            item.isDirectory() &&
            name === "refs" &&
            (await metadata.observe(path, "directory")) &&
            !(await NodeFSP.readdir(path)).length
          )
            continue;
          if (item.isDirectory() && name === "logs") {
            if (!(await metadata.observe(path, "directory"))) return null;
            if ((await NodeFSP.readdir(path)).some((log) => log !== "HEAD")) return null;
            path = NodePath.join(path, "HEAD");
          } else if (!item.isFile()) return null;
          else if (["HEAD", "gitdir", "commondir", "index", setupProofName].includes(name)) {
            if (!(await metadata.observe(path, "file"))) return null;
            continue;
          } else if (
            ![
              "ORIG_HEAD",
              "FETCH_HEAD",
              "COMMIT_EDITMSG",
              "AUTO_MERGE",
              "REBASE_HEAD",
              "MERGE_RR",
              "gc.log",
            ].includes(name)
          )
            return null;
          const read = await metadata.readRegularMetadataFile(path, maxWorktreeMetadataBytes);
          if (read.kind !== "ok") return null;
          if (name === "gc.log") {
            await preserveGcLog(common, read.bytes);
            const saved = await metadata.readRegularMetadataFile(
              savedGcLogPath(common, read.bytes),
              maxWorktreeMetadataBytes,
            );
            if (saved.kind !== "ok" || !saved.bytes.equals(read.bytes)) return null;
            continue;
          }
          if (name === "MERGE_RR") {
            if (read.bytes.length !== 0) return null;
            continue;
          }
          if (name === "AUTO_MERGE" || name === "REBASE_HEAD") {
            const marker = read.bytes.toString("utf8");
            const hash = marker.slice(0, -1);
            if (!marker.endsWith("\n") || !gitObjectIdPattern.test(hash) || /^0+$/.test(hash))
              return null;
            if (name === "AUTO_MERGE") autoMergeTree = hash;
            else tips.add(hash);
            continue;
          }
          if (name === "COMMIT_EDITMSG") {
            commitMessage = read.bytes;
            continue;
          }
          const hashes = readWorktreeTips(read.bytes, name);
          if (!hashes) return null;
          for (const hash of hashes) tips.add(hash);
        }
        return { admin, tips, commitMessage, autoMergeTree, metadata };
      }
      return null;
    },
    catch: removalIoError("inspect registration", target),
  });

export const gitFileIdentity = (file: string) =>
  Effect.tryPromise({
    try: async () => {
      const [stat, checkout] = await Promise.all([
        NodeFSP.lstat(file, { bigint: true }),
        NodeFSP.lstat(NodePath.dirname(file), { bigint: true }),
      ]);
      if (!stat.isFile() || stat.ino === 0n || !checkout.isDirectory() || stat.dev !== checkout.dev)
        throw new Error("Expected a linked worktree");
      return filesystemIdentity(stat.ino, stat.birthtimeNs, stat.ctimeNs);
    },
    catch: removalIoError("inspect gitfile", file),
  });

export const checkoutDirectoryIdentity = (directory: string) =>
  Effect.tryPromise({
    try: async () => {
      const [stat, parent] = await Promise.all([
        NodeFSP.lstat(directory, { bigint: true }),
        NodeFSP.stat(NodePath.dirname(directory), { bigint: true }),
      ]);
      if (!stat.isDirectory() || stat.ino === 0n || stat.dev !== parent.dev)
        throw new Error("Expected a worktree directory on its parent's filesystem");
      return filesystemIdentity(stat.ino, stat.birthtimeNs);
    },
    catch: removalIoError("inspect directory", directory),
  });

// A hard link from Git's backlink publishes the lock exclusively and identifies it after a crash.
export const ownsWindowsRemovalLock = (admin: string) =>
  Effect.tryPromise({
    try: async () => {
      const locked = await NodeFSP.lstat(NodePath.join(admin, "locked"), { bigint: true }).catch(
        missingSetupPath,
      );
      if (!locked?.isFile() || locked.ino === 0n) return false;
      const backlink = await NodeFSP.lstat(NodePath.join(admin, "gitdir"), { bigint: true });
      return backlink.isFile() && locked.dev === backlink.dev && locked.ino === backlink.ino;
    },
    catch: removalIoError("inspect lock", admin),
  });

export const clearWindowsRemovalLock = Effect.fn("WorktreeRemoval.clearLock")(function* (
  admin: string,
) {
  if (!(yield* ownsWindowsRemovalLock(admin))) return false;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(NodePath.join(admin, "locked"));
  return true;
});

export const removeEmptyWindowsRemovalStage = Effect.fn("WorktreeRemoval.removeEmptyStage")(
  function* (stage: string, pointerIdentity: string, directoryIdentity?: string) {
    const fs = yield* FileSystem.FileSystem;
    if (
      !(yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(stage),
        catch: removalIoError("inspect stage", stage),
      })).isDirectory()
    )
      return false;
    const observed = yield* checkoutDirectoryIdentity(stage);
    const files = yield* fs.readDirectory(stage);
    if (files.length === 0) {
      if (!matchesFilesystemIdentity(observed, directoryIdentity)) return true;
    } else {
      if (
        files.length !== 1 ||
        files[0] !== ".git" ||
        (directoryIdentity !== undefined && !matchesFilesystemIdentity(observed, directoryIdentity))
      )
        return false;
      const pointer = NodePath.join(stage, ".git");
      if (!matchesFilesystemIdentity(yield* gitFileIdentity(pointer), pointerIdentity))
        return false;
      yield* fs.remove(pointer);
    }
    if ((yield* checkoutDirectoryIdentity(stage)) !== observed) return false;
    return yield* removeEmptyDirectory(stage);
  },
);

type RemovalEntry = {
  readonly relative: string;
  readonly directory: boolean;
  readonly identity: string;
};
const RemovalIdentities = Schema.Record(Schema.String, Schema.String);
type RemovalPlan = typeof RemovalIdentities.Type;
const encodeRemovalPlan = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      receiptHash: Schema.String,
      root: Schema.String,
      checkout: RemovalIdentities,
      admin: RemovalIdentities,
      saved: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
);

const pathEscapes = (rel: string) =>
  rel === ".." || rel.startsWith(".." + NodePath.sep) || NodePath.isAbsolute(rel);

const pathsOverlap = (left: string, right: string) => {
  const relA = NodePath.relative(left, right);
  const relB = NodePath.relative(right, left);
  return relA === "" || !pathEscapes(relA) || relB === "" || !pathEscapes(relB);
};

const isValidSavedRelativePath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");

const verifyBackupPair = async (
  checkoutRoot: string,
  savedRoot: string,
  checkoutRelative: string,
  savedRelative: string,
  copy: SavedCopy | undefined,
) => {
  if (NodePath.relative(await NodeFSP.realpath(savedRoot), savedRoot) !== "")
    throw new Error("Saved backup root changed during removal");
  const realCheckout = await NodeFSP.realpath(checkoutRoot);
  if (pathsOverlap(checkoutRoot, savedRoot) || pathsOverlap(realCheckout, savedRoot))
    throw new Error("Saved backup root overlaps checkout");
  const source = NodePath.join(realCheckout, checkoutRelative);
  const sourceRel = NodePath.relative(realCheckout, source);
  if (sourceRel === "" || pathEscapes(sourceRel))
    throw new Error("Saved source path escapes checkout root");
  const sourceParent = NodePath.dirname(source);
  if (NodePath.relative(sourceParent, await NodeFSP.realpath(sourceParent)) !== "")
    throw new Error("Saved source directory changed during removal");
  const backup = NodePath.join(savedRoot, savedRelative);
  const backupRel = NodePath.relative(savedRoot, backup);
  if (backupRel === "" || pathEscapes(backupRel))
    throw new Error("Saved backup path escapes backup root");
  const backupParent = NodePath.dirname(backup);
  if (NodePath.relative(backupParent, await NodeFSP.realpath(backupParent)) !== "")
    throw new Error("Saved backup directory changed during removal");
  await verifySavedPair(source, backup, copy);
};

const collectSavedFiles = async (
  savedRoot: string,
  checkoutRoot: string,
  stageRoot: string,
  signal: AbortSignal,
  savedOnly: ReadonlySet<string>,
  copies: ReadonlyMap<string, SavedCopy>,
): Promise<string[]> => {
  if (NodePath.relative(await NodeFSP.realpath(savedRoot), savedRoot) !== "")
    throw new Error("Saved backup root is not a canonical directory");
  const rootStat = await NodeFSP.lstat(savedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.ino === 0n)
    throw new Error("Saved backup root is not a directory");
  if (pathsOverlap(savedRoot, checkoutRoot) || pathsOverlap(savedRoot, stageRoot))
    throw new Error("Saved backup root overlaps checkout or stage");
  const saved: string[] = [];
  let count = 0;
  const visit = async (directory: string, parent: string, depth: number) => {
    for (const name of (await NodeFSP.readdir(directory)).sort()) {
      signal.throwIfAborted();
      if (++count > MAX_REMOVAL_ENTRIES || depth > 128)
        throw new Error("Saved backup exceeds removal inspection limit");
      const target = NodePath.join(directory, name);
      const relative = parent ? parent + "/" + name : name;
      const stat = await NodeFSP.lstat(target, { bigint: true });
      if (stat.isDirectory()) {
        // A verified, expired cache has no source left to unlink.
        if (savedOnly.has(relative)) continue;
        await visit(target, relative, depth + 1);
      } else if (stat.isFile() || stat.isSymbolicLink()) {
        await verifyBackupPair(checkoutRoot, savedRoot, relative, relative, copies.get(relative));
        saved.push(relative);
      } else {
        throw new Error(`Unsupported entry in saved backup: ${relative}`);
      }
    }
  };
  await visit(savedRoot, "", 1);
  return saved;
};
const checkoutIgnored = new Set([".git"]);
const adminIgnored = new Set(["gitdir", "locked", windowsRemovalPlanName]);

const entryIdentity = async (
  target: string,
  device: bigint,
  retainHardlinkIdentity: boolean | "capture" = false,
  signal?: AbortSignal,
) => {
  const stat = await NodeFSP.lstat(target, { bigint: true });
  if (stat.ino === 0n || stat.dev !== device)
    throw new Error("Entry has no removal identity on the checkout filesystem");
  const directory = stat.isDirectory();
  // Unlinking a child changes its parent's timestamps, but not its directory identity.
  const fileId = filesystemIdentity(stat.ino, stat.birthtimeNs, stat.mode);
  if (directory) return { directory, identity: fileId };
  const identity = [fileId, stat.ctimeNs, stat.mtimeNs, stat.size].join("/");
  if (
    retainHardlinkIdentity === false ||
    (retainHardlinkIdentity === "capture" && stat.nlink === 1n)
  ) {
    return { directory, identity, sharedInode: stat.nlink > 1n ? stat.ino : undefined };
  }

  // Other entries in the plan can alias this inode. Their removal changes its ctime and link count.
  const stable = [fileId, stat.mtimeNs, stat.size];
  const stamp = (value: typeof stat) =>
    [
      value.dev,
      value.ino,
      value.birthtimeNs,
      value.mode,
      value.ctimeNs,
      value.mtimeNs,
      value.size,
    ].join("/");
  const hash = NodeCrypto.createHash("sha256");
  if (stat.isSymbolicLink()) hash.update(await NodeFSP.readlink(target, { encoding: "buffer" }));
  else if (stat.isFile()) {
    if (stat.size > 512n * 1024n ** 2n)
      throw new Error("Hardlink exceeds removal inspection limit");
    const handle = await NodeFSP.open(target, "r");
    try {
      if (stamp(await handle.stat({ bigint: true })) !== stamp(stat))
        throw new Error("File changed before removal inspection");
      const buffer = Buffer.allocUnsafe(128 * 1024);
      let remaining = Number(stat.size);
      while (remaining > 0) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(remaining, buffer.length),
          null,
        );
        if (bytesRead === 0) throw new Error("File was truncated during removal inspection");
        hash.update(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      if (stamp(await handle.stat({ bigint: true })) !== stamp(stat))
        throw new Error("File changed during removal inspection");
    } finally {
      await handle.close();
    }
  } else throw new Error("Unsupported hardlink in removal plan");
  if (stamp(await NodeFSP.lstat(target, { bigint: true })) !== stamp(stat))
    throw new Error("File changed during removal inspection");
  return {
    directory,
    identity: `linked/${stable.join("/")}/${hash.digest("hex")}`,
    original: identity,
  };
};

const listRemovalEntries = async (
  root: string,
  device: bigint,
  signal: AbortSignal,
  ignored: ReadonlySet<string>,
  captureHardlinks: "setup" | "checkout" | false,
  approved?: RemovalPlan,
): Promise<RemovalEntry[]> => {
  const entries: RemovalEntry[] = [];
  const aliases = new Map<bigint, { index: number; identity: string }>();
  if ((await NodeFSP.lstat(root, { bigint: true })).dev !== device)
    throw new Error("Removal root is on a different filesystem");
  let count = 0;
  const visit = async (directory: string, parent: string, depth: number) => {
    for (const name of (await NodeFSP.readdir(directory)).sort()) {
      signal.throwIfAborted();
      if (!parent && ignored.has(name.toLowerCase())) continue;
      if (++count > MAX_REMOVAL_ENTRIES || depth > 128)
        throw new Error("Checkout exceeds removal inspection limit");
      const target = NodePath.join(directory, name);
      const relative = parent ? parent + "/" + name : name;
      const expected = approved && Object.getOwnPropertyDescriptor(approved, relative)?.value;
      const hardlink = approved
        ? typeof expected === "string" && expected.startsWith("linked/")
        : captureHardlinks === "setup" && "capture";
      const info = await entryIdentity(target, device, hardlink, signal);
      if (approved && !matchesFilesystemIdentity(info.identity, expected))
        throw new Error(`Checkout entry changed during removal: ${relative}`);
      if (info.directory) await visit(target, relative, depth + 1);
      let identity = info.identity;
      // Only siblings removed by this walk can change each other's ctime. A single
      // checkout name can have thousands of external links, including the backup.
      if (!approved && captureHardlinks === "checkout" && info.sharedInode !== undefined) {
        const first = aliases.get(info.sharedInode);
        if (!first) aliases.set(info.sharedInode, { index: entries.length, identity });
        else {
          if (first.identity !== identity)
            throw new Error("Alias changed during removal inspection");
          const sibling = entries[first.index]!;
          if (sibling.identity.startsWith("linked/")) identity = sibling.identity;
          else {
            const linked = await entryIdentity(target, device, true, signal);
            if (linked.original !== identity) throw new Error("Alias changed before hashing");
            identity = linked.identity;
            entries[first.index] = { ...sibling, identity };
          }
        }
      }
      entries.push({ relative, directory: info.directory, identity });
    }
  };
  await visit(root, "", 1);
  return entries;
};

const identities = (entries: readonly RemovalEntry[]): RemovalPlan =>
  Object.fromEntries(entries.map(({ relative, identity }) => [relative, identity]));

const readRemovalPlan = async (
  file: string,
  requestIdentity: string,
  expectedReceiptHash: string | undefined,
  requiresSaved: boolean,
) => {
  const before = await NodeFSP.lstat(file, { bigint: true }).catch(missingSetupPath);
  if (!before?.isFile() || before.ino === 0n || before.size > MAX_REMOVAL_PLAN_BYTES)
    throw new Error("Unrecognized Windows removal plan");
  const handle = await NodeFSP.open(file, "r");
  try {
    if (!sameSetupFile(await handle.stat({ bigint: true }), before))
      throw new Error("Windows removal plan changed before reading");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (
      BigInt(bytesRead) !== before.size ||
      !sameSetupFile(await NodeFSP.lstat(file, { bigint: true }), before)
    )
      throw new Error("Windows removal plan changed while reading");
    const plan = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (
      !expectedReceiptHash ||
      plan?.receiptHash !== expectedReceiptHash ||
      typeof plan.root !== "string" ||
      !plan.checkout ||
      typeof plan.checkout !== "object" ||
      Array.isArray(plan.checkout) ||
      !plan.admin ||
      typeof plan.admin !== "object" ||
      Array.isArray(plan.admin) ||
      (requiresSaved && !Array.isArray(plan.saved)) ||
      (!requiresSaved && plan.saved !== undefined) ||
      (plan.saved !== undefined &&
        (!Array.isArray(plan.saved) || !plan.saved.every(isValidSavedRelativePath)))
    )
      throw new Error("Unrecognized Windows removal plan");
    // Setup seals the checkout and Git admin folder on one volume. A pre-upgrade plan
    // with a different device on any entry cannot be rebound to the checkout's volume.
    const scope = /^(v2|0|[1-9]\d*)\/[1-9]\d*\/-?\d+$/.exec(plan.root)?.[1];
    if (!scope || (scope !== "v2" && !requestIdentity.startsWith(scope + "/")))
      throw new Error("Removal plan does not match the release filesystem");
    for (const entries of [plan.checkout, plan.admin]) {
      for (const name in entries) {
        const stamp = entries[name];
        if (
          typeof stamp !== "string" ||
          (stamp.startsWith("linked/")
            ? /^linked\/([^/]+)\/[1-9]\d*\/-?\d+\/\d+\/-?\d+\/\d+\/[a-f0-9]{64}$/.exec(stamp)?.[1]
            : /^([^/]+)\/[1-9]\d*\/-?\d+\/\d+(?:\/-?\d+\/-?\d+\/\d+)?$/.exec(stamp)?.[1]) !== scope
        )
          throw new Error("Removal plan spans filesystems or has an invalid identity");
      }
    }
    return plan as {
      root: string;
      checkout: RemovalPlan;
      admin: RemovalPlan;
      saved?: ReadonlyArray<string>;
    };
  } finally {
    await handle.close();
  }
};

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const adminDir = path.resolve(
      worktreePath,
      yield* fileSystem.readLink(path.join(worktreePath, ".git")),
    );
    const pointsBackTo = path.dirname(
      path.resolve(
        adminDir,
        gitOutputLine(yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))),
      ),
    );
    return (yield* fileSystem.realPath(pointsBackTo)) === (yield* fileSystem.realPath(worktreePath))
      ? Option.some(adminDir)
      : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (
    (yield* fileSystem.stat(path.join(worktreePath, ".git"))).type === "File" ||
    Option.isSome(yield* annexedAdminDir(worktreePath))
  );
});

interface PrepareLinkedWorktreeRemovalInput<A, E, R, VE = never> {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly release?: Pick<
    ReleaseRequest,
    | "identity"
    | "head"
    | "branch"
    | "directoryIdentity"
    | "savedFiles"
    | "savedCopiesV1"
    | "savedSetupExtras"
    | "savedSetupCaches"
  > & {
    readonly setupReceiptHash?: string;
  };
  /**
   * Nobody asked for this removal, so it may only delete what it inspected. Names the populated
   * submodules, which `force` covers. A Windows release has a verified removal of its own.
   */
  readonly unattended?: { readonly submodules: ReadonlyArray<string> };
  readonly resume?: boolean;
  readonly verifyReleaseHistory?: Effect.Effect<void, VE>;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly awaitIndexRefresh: GitVcsDriver.GitVcsDriver["Service"]["awaitWorktreeIndexRefresh"];
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<A, E, R>;
}

const inspectUnattended = <A, E, R, VE>(
  input: PrepareLinkedWorktreeRemovalInput<A, E, R, VE>,
  adminDir: string,
) => {
  const target = {
    setupProof: NodePath.join(adminDir, setupProofName),
    operation: input.operation,
    worktreePath: input.worktreePath,
    submodules: input.unattended?.submodules ?? [],
    execute: input.execute,
    ...(input.release?.savedFiles === undefined
      ? {}
      : { backup: { root: input.release.savedFiles, copies: input.release.savedCopiesV1 ?? [] } }),
  };
  return inspectCheckout(target).pipe(Effect.map((checkout) => ({ target, checkout })));
};

const prepareStandardLinkedWorktreeRemoval = Effect.fn(
  "WorktreeRemoval.prepareStandardLinkedWorktreeRemoval",
)(function* <A, E, R, VE = never>(
  input: PrepareLinkedWorktreeRemovalInput<A, E, R, VE>,
  alreadyInspected?: Effect.Success<ReturnType<typeof inspectUnattended>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktreePath = input.worktreePath;
  const gitFile = path.join(worktreePath, ".git");
  const resuming = input.resume === true;
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const failedToDelete = (folders: ReadonlyArray<string>) => (cause: unknown) =>
    folderHoldersOf(folders, cause).pipe(
      Effect.flatMap((holders) =>
        Effect.fail(
          refuse(
            `failed to delete '${worktreePath}'${holders.length > 0 ? `: ${formatFolderHolders(holders)}` : ""}`,
            cause,
          ),
        ),
      ),
    );
  const windows = yield* HostProcess.isWindows;
  const legacyStage = windowsRemovalStage(worktreePath);
  let stage = legacyStage;
  if (resuming) {
    if (!input.release || input.force) return yield* notAWorktree;
    let foundStage: string | undefined;
    for (const candidate of windowsRemovalStages(worktreePath, input.release.identity)) {
      const canonicalCandidate = yield* existingWorkspacePath(candidate).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (canonicalCandidate !== candidate) continue;
      const candidatePointer = path.join(candidate, ".git");
      const isPointerFile = yield* fileSystem.stat(candidatePointer).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!isPointerFile) continue;
      if (
        matchesFilesystemIdentity(
          yield* gitFileIdentity(candidatePointer).pipe(Effect.orElseSucceed(() => undefined)),
          input.release.identity,
        )
      ) {
        foundStage = candidate;
        break;
      }
    }
    if (!foundStage) return yield* notAWorktree;
    stage = foundStage;
  } else if (windows && input.release) {
    const legacyPresent = yield* Effect.tryPromise({
      try: async () => {
        const stat = await NodeFSP.lstat(legacyStage).catch(missingSetupPath);
        if (!stat) return "missing" as const;
        if (
          stat.isDirectory() &&
          NodePath.relative(await NodeFSP.realpath(legacyStage), legacyStage) === "" &&
          (await NodeFSP.readdir(legacyStage)).length === 0
        )
          return "empty-dir" as const;
        return "occupied" as const;
      },
      catch: (cause) => refuse(`cannot inspect '${worktreePath}'`, cause),
    });
    if (legacyPresent === "empty-dir") {
      stage = windowsRemovalStage(worktreePath, input.release.identity);
    }
  }
  const stagedPointer = path.join(stage, ".git");
  const checkout = resuming ? stage : worktreePath;
  const pointer = resuming ? stagedPointer : gitFile;
  // Git refuses to remove a worktree with untracked files unless forced, but
  // its check honors `status.showUntrackedFiles=no` and would delete them.
  const statusConfig = ["-c", "status.showUntrackedFiles=normal"];
  // A checkout created moments ago may still be swapping in its refreshed index. Removing it or
  // snapshotting its admin folder first would race that. Git still removes the admin folder of a
  // checkout folder that is gone, so without a pointer the wait covers all of this repository's.
  const refreshedGitDir = yield* fileSystem.stat(pointer).pipe(
    Effect.flatMap((info) =>
      info.type === "File"
        ? Effect.map(fileSystem.readFileString(pointer), (contents) => {
            const line = gitOutputLine(contents);
            return line.startsWith("gitdir: ")
              ? path.resolve(path.dirname(pointer), line.slice("gitdir: ".length))
              : undefined;
          })
        : Effect.succeed(pointer),
    ),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(null)
        : Effect.fail(refuse(`cannot inspect '${pointer}'`, error)),
    ),
  );
  if (refreshedGitDir === null) {
    // Outside a repository no checkout of it can be refreshing, and Git's removal gives the verdict.
    const common = yield* input
      .execute({
        operation: input.operation,
        cwd: input.cwd,
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      })
      .pipe(
        Effect.map((result) => gitOutputLine(result.stdout)),
        Effect.catchIf(
          (error) => error.reason === "not_a_repository",
          () => Effect.undefined,
        ),
      );
    if (common !== undefined) yield* input.awaitIndexRefresh(path.join(common, "worktrees"));
  } else if (refreshedGitDir !== undefined) {
    yield* input.awaitIndexRefresh(refreshedGitDir);
  }
  const unattended = input.unattended !== undefined && !(windows && input.release !== undefined);
  const linked =
    (windows || unattended) &&
    (yield* fileSystem.stat(pointer).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    ));
  if (!linked) {
    if (resuming || (windows && input.release)) return yield* notAWorktree;
    return input.run([
      ...statusConfig,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ]);
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(
        Effect.flatMap((result) =>
          result.stdoutTruncated || result.stderrTruncated
            ? Effect.fail(refuse("incomplete Git inspection"))
            : Effect.succeed(result.stdout),
        ),
      );
  const samePath = (left: string, right: string) =>
    Effect.all([existingWorkspacePath(left), existingWorkspacePath(right)]).pipe(
      Effect.map(([a, b]) => a === b),
      Effect.orElseSucceed(() => false),
    );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const adminDir = path.resolve(
    checkout,
    gitOutputLine(
      yield* gitOutput(checkout, ["rev-parse", "--absolute-git-dir"]).pipe(
        Effect.mapError(() => notAWorktree),
      ),
    ),
  );
  const commonDir = path.resolve(
    input.cwd,
    gitOutputLine(yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])),
  );
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    Effect.flatMap((gitdir) => {
      const backlink = path.resolve(adminDir, gitOutputLine(gitdir));
      return resuming
        ? Effect.succeed(path.relative(backlink, gitFile) === "")
        : samePath(backlink, gitFile);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const refuseLocked = Effect.gen(function* () {
    const locked = yield* fileSystem.stat(lockFile).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
      ),
    );
    if (
      !locked ||
      (resuming &&
        (yield* ownsWindowsRemovalLock(adminDir).pipe(Effect.mapError(() => notAWorktree))))
    )
      return;
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  });
  yield* refuseLocked;
  const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
  let cleanIndex = "";
  if (!input.force && !resuming) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    cleanIndex = index;
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* gitOutput(
      worktreePath,
      [...statusConfig, "status", "--porcelain", "--ignore-submodules=none"],
      boundEnv,
    );
    if (status !== "")
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  const inspectError = (cause: unknown) => refuse(`cannot inspect '${worktreePath}'`, cause);
  if (unattended) {
    const { target, checkout } =
      alreadyInspected ??
      (yield* inspectUnattended(input, adminDir).pipe(Effect.mapError(inspectError)));
    // Git would report a lock taken since then only after the files are gone.
    return refuseLocked.pipe(
      Effect.andThen(
        deleteInspectedCheckout(checkout, target).pipe(
          Effect.catch((cause) =>
            cause.changed === undefined
              ? failedToDelete([worktreePath])(cause)
              : Effect.fail(
                  new GitCommandError({
                    operation: input.operation,
                    command: "git worktree remove",
                    cwd: input.cwd,
                    detail: cause.message,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.andThen(input.run([...statusConfig, "worktree", "remove", "--", worktreePath])),
    );
  }
  if (!input.release || input.force) {
    const contents = yield* fileSystem.readFileString(gitFile).pipe(Effect.mapError(inspectError));
    return fileSystem.remove(worktreePath, { recursive: true }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          if (!(yield* fileSystem.exists(gitFile)))
            yield* fileSystem.writeFileString(gitFile, contents, { flag: "wx" });
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not restore Git pointer after worktree removal failed", {
              error,
            }),
          ),
        ),
      ),
      Effect.andThen(input.run([...statusConfig, "worktree", "remove", "--", worktreePath])),
      Effect.catch(failedToDelete([worktreePath])),
    );
  }
  const approved = input.release;
  const changed = refuse(`contents of '${worktreePath}' changed during removal`);
  if (
    !matchesFilesystemIdentity(
      yield* gitFileIdentity(pointer).pipe(Effect.mapError(inspectError)),
      approved.identity,
    )
  )
    return yield* changed;
  // A sibling can be renamed atomically even when the repository is on another volume.
  // Git may prune its own registration, so no checkout contents belong inside the admin directory.
  if (!resuming && (yield* fileSystem.exists(stage).pipe(Effect.mapError(inspectError))))
    return yield* refuse(`worktree removal is already staged at '${stage}'`);
  const setupProof = path.join(adminDir, setupProofName);
  const setupReceiptHash =
    approved.setupReceiptHash &&
    (resuming || (yield* fileSystem.exists(setupProof).pipe(Effect.mapError(inspectError))))
      ? approved.setupReceiptHash
      : undefined;
  const planFile = path.join(adminDir, windowsRemovalPlanName);
  const inspect = <B>(read: (signal: AbortSignal) => Promise<B>) =>
    Effect.tryPromise({ try: read, catch: inspectError }).pipe(
      Effect.timeout("10 minutes"),
      Effect.mapError((error) => (error._tag === "GitCommandError" ? error : inspectError(error))),
    );
  const savedRoot = approved.savedFiles;
  const copies = new Map<string, SavedCopy>();
  for (const copy of approved.savedCopiesV1 ?? [])
    for (const name of copy.names) copies.set(name, copy);
  const plan = resuming
    ? yield* inspect(() =>
        readRemovalPlan(planFile, approved.identity, setupReceiptHash, savedRoot !== undefined),
      )
    : undefined;
  const root = yield* checkoutDirectoryIdentity(checkout).pipe(Effect.mapError(inspectError));
  const device = yield* inspect(async () => (await NodeFSP.lstat(checkout, { bigint: true })).dev);
  if (
    plan &&
    (!matchesFilesystemIdentity(root, plan.root) ||
      (yield* fileSystem.exists(worktreePath).pipe(Effect.mapError(inspectError))))
  )
    return yield* changed;
  const entries = yield* inspect((signal) =>
    listRemovalEntries(
      checkout,
      device,
      signal,
      checkoutIgnored,
      setupReceiptHash !== undefined ? "setup" : savedRoot !== undefined && "checkout",
      plan?.checkout,
    ),
  );
  // Use the original inventory on resume. A partially removed install is not
  // evidence that idle cleanup had removed it before the release started.
  const caches = approved.savedSetupCaches;
  const savedOnly = new Set<string>();
  if (setupReceiptHash && savedRoot && approved.savedSetupExtras && caches) {
    const installed = plan
      ? Object.hasOwn(plan.checkout, "node_modules")
      : entries.some((entry) => entry.relative === "node_modules");
    if (!installed) {
      const verified = yield* inspect(async (signal) => {
        const proof = await readSetupProof(adminDir, await NodeFSP.realpath(input.cwd), checkout);
        if (!proof || proof.inPlace) return false;
        const modules = new Set(Object.keys(proof.modules).map((name) => name.toLowerCase()));
        const isModule = (name: string) => modules.has(name.toLowerCase());
        if (
          plan
            ? Object.keys(plan.checkout).some(isModule)
            : entries.some(({ relative }) => isModule(relative))
        )
          return false;
        return matchesSavedCaches(savedRoot, proof, caches, signal);
      });
      if (!verified) return yield* changed;
      for (const name of caches.roots) savedOnly.add(name);
    }
  }
  const savedList = resuming
    ? plan?.saved
    : savedRoot !== undefined
      ? yield* inspect((signal) =>
          collectSavedFiles(savedRoot, worktreePath, stage, signal, savedOnly, copies),
        )
      : undefined;
  const savedMap = new Map<string, string>(
    (savedList ?? []).map((relative) => [windows ? relative.toLowerCase() : relative, relative]),
  );
  const admin = setupReceiptHash
    ? (plan?.admin ??
      identities(
        yield* inspect((signal) =>
          listRemovalEntries(adminDir, device, signal, adminIgnored, false),
        ),
      ))
    : undefined;
  const tracked = new Set(
    cleanIndex
      .split("\0")
      .filter((entry) => /^(100644|100755|120000|160000) /.test(entry))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
  );
  const isTrackedFile = (entry: (typeof entries)[number]) =>
    !entry.directory && tracked.has(entry.relative);
  // If a tracked file is locked, leave setup output available to the original checkout.
  const deletionOrder = entries
    .filter(isTrackedFile)
    .concat(entries.filter((entry) => !isTrackedFile(entry)));
  const removedTracked: string[] = [];
  const stagedEnv = { GIT_DIR: adminDir, GIT_WORK_TREE: stage };
  const sameCheckout = Effect.gen(function* () {
    if (
      !(yield* ownsWindowsRemovalLock(adminDir)) ||
      !matchesFilesystemIdentity(yield* gitFileIdentity(stagedPointer), approved.identity)
    )
      return false;
    const back = gitOutputLine(yield* fileSystem.readFileString(path.join(adminDir, "gitdir")));
    const detached = approved.branch === "";
    const branchRef = detached ? "HEAD" : "refs/heads/" + approved.branch;
    const binding = gitOutputLine(
      yield* gitOutput(stage, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], stagedEnv),
    ).split(/\r?\n/);
    return (
      path.relative(path.resolve(adminDir, back), gitFile) === "" &&
      binding.length === 2 &&
      binding[0] === approved.head &&
      binding[1] === branchRef &&
      (detached ||
        gitOutputLine(
          yield* gitOutput(stage, ["symbolic-ref", "--no-recurse", "HEAD"], stagedEnv),
        ) === branchRef)
    );
  });
  const verifyAdmin = Effect.gen(function* () {
    if (!admin) return;
    const remaining = yield* inspect((signal) =>
      listRemovalEntries(adminDir, device, signal, adminIgnored, false, admin),
    );
    if (remaining.length !== Object.keys(admin).length) return yield* changed;
  });
  const removeContents = Effect.gen(function* () {
    if (
      !(yield* sameCheckout) ||
      (yield* checkoutDirectoryIdentity(stage)) !== root ||
      (yield* fileSystem.exists(worktreePath)) ||
      (approved.setupReceiptHash && !setupReceiptHash && (yield* fileSystem.exists(setupProof)))
    )
      return yield* changed;
    if (input.verifyReleaseHistory) yield* input.verifyReleaseHistory;
    yield* verifyAdmin;
    if (savedRoot && approved.savedCopiesV1) {
      const live = new Set(entries.map((entry) => entry.relative));
      yield* inspect((signal) =>
        verifyCopies(
          stage,
          savedRoot,
          approved.savedCopiesV1!,
          signal,
          (name) =>
            live.has(name) ||
            (!plan && ![...savedOnly].some((root) => name.startsWith(root + "/"))),
        ),
      );
    }
    if (setupReceiptHash && admin) {
      // Recheck metadata whose contents are outside Node's timestamps and primary data stream.
      if (windowsSetupHost)
        yield* inspect((signal) =>
          checkWindowsWorktreeFiles(stage, { privateStage: true, signal }),
        );
      if (resuming && windowsSetupHost) {
        const targets = (yield* fileSystem.readDirectory(adminDir)).filter(
          (name) => name !== windowsRemovalPlanName,
        );
        yield* inspect((signal) => checkWindowsWorktreeFiles(adminDir, { targets, signal }));
      }
      if (!resuming) {
        const encoded = yield* encodeRemovalPlan({
          receiptHash: setupReceiptHash,
          root,
          checkout: identities(entries),
          admin,
          ...(savedList !== undefined ? { saved: savedList } : {}),
        });
        const contents = Buffer.from(encoded);
        if (contents.length > MAX_REMOVAL_PLAN_BYTES) return yield* changed;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const temp = yield* fileSystem.makeTempFileScoped({
              directory: commonDir,
              prefix: "t3-removal-",
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const handle = yield* fileSystem.open(temp, { flag: "w" });
                yield* handle.writeAll(contents);
                yield* handle.sync;
              }),
            );
            yield* fileSystem.link(temp, planFile);
          }),
        );
      }
    }
    for (const entry of deletionOrder) {
      const target = path.join(stage, entry.relative);
      if (
        path.relative(path.dirname(target), yield* fileSystem.realPath(path.dirname(target))) !== ""
      )
        return yield* changed;
      if (
        (yield* Effect.tryPromise({
          try: (signal) =>
            entryIdentity(target, device, entry.identity.startsWith("linked/"), signal),
          catch: removalIoError("inspect entry", target),
        })).identity !== entry.identity
      )
        return yield* changed;
      if (entry.directory) {
        if (!(yield* removeEmptyDirectory(target))) return yield* changed;
      } else {
        const savedRelative =
          savedRoot !== undefined
            ? savedMap.get(windows ? entry.relative.toLowerCase() : entry.relative)
            : undefined;
        if (savedRoot !== undefined && savedRelative !== undefined) {
          yield* Effect.tryPromise({
            try: () =>
              verifyBackupPair(
                stage,
                savedRoot,
                entry.relative,
                savedRelative,
                copies.get(savedRelative),
              ),
            catch: () => changed,
          });
        }
        yield* fileSystem.remove(target);
      }
      if (tracked.has(entry.relative)) removedTracked.push(entry.relative);
    }
  });
  const restoreDeleted = Effect.gen(function* () {
    // A partially removed setup no longer matches the aggregate seal. Keep its exact deletion
    // plan with the staged checkout so either cleanup or its owner can finish the release.
    if (setupReceiptHash && (yield* fileSystem.exists(planFile))) return;
    if ((yield* fileSystem.exists(worktreePath)) || !(yield* sameCheckout)) return;
    if ((yield* gitOutput(stage, ["ls-files", "--stage", "-z"], stagedEnv)) !== cleanIndex) return;
    if (removedTracked.length) {
      // A file written by its owner during removal takes precedence over its indexed contents.
      yield* input.execute({
        operation: input.operation,
        cwd: stage,
        args: ["checkout-index", "-z", "--stdin"],
        env: stagedEnv,
        stdin: removedTracked.join("\0") + "\0",
      });
    }
    if (!(yield* fileSystem.exists(worktreePath))) {
      yield* fileSystem.rename(stage, worktreePath);
      yield* clearWindowsRemovalLock(adminDir);
    }
  });
  const unregister = Effect.gen(function* () {
    yield* removeContents;
    const remaining = yield* fileSystem.readDirectory(stage);
    if (
      remaining.length !== 1 ||
      remaining[0] !== ".git" ||
      !(yield* sameCheckout) ||
      (yield* fileSystem.exists(worktreePath))
    )
      return yield* changed;
    if (input.verifyReleaseHistory) yield* input.verifyReleaseHistory;
    yield* verifyAdmin;
    if (!(yield* clearWindowsRemovalLock(adminDir))) return yield* changed;
    // Without --force, Git refuses a replacement directory at the original path.
    const result = yield* input.run([...statusConfig, "worktree", "remove", "--", worktreePath]);
    if (
      typeof result === "object" &&
      result !== null &&
      "exitCode" in result &&
      result.exitCode !== 0
    )
      return yield* refuse(`failed to unregister '${worktreePath}'`);
    return result;
  });
  return Effect.gen(function* () {
    if (
      approved.directoryIdentity !== undefined &&
      !matchesFilesystemIdentity(
        yield* checkoutDirectoryIdentity(checkout),
        approved.directoryIdentity,
      )
    )
      return yield* changed;
    if (resuming) {
      if (!(yield* ownsWindowsRemovalLock(adminDir))) {
        const remaining = yield* fileSystem.readDirectory(stage);
        if (remaining.length !== 1 || remaining[0] !== ".git") return yield* changed;
        yield* fileSystem.link(path.join(adminDir, "gitdir"), lockFile);
      }
    } else {
      if (yield* fileSystem.exists(stage))
        return yield* refuse(`worktree removal is already staged at '${stage}'`);
      yield* fileSystem.link(path.join(adminDir, "gitdir"), lockFile);
      yield* fileSystem.rename(worktreePath, stage);
    }
    const result = yield* unregister.pipe(
      Effect.tapError(() =>
        restoreDeleted.pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not restore checkout after worktree removal failed", {
              error,
            }),
          ),
        ),
      ),
    );
    if (
      !(yield* removeEmptyWindowsRemovalStage(stage, approved.identity, approved.directoryIdentity))
    )
      return yield* changed;
    return result;
  }).pipe(Effect.catch(failedToDelete([worktreePath, stage])));
});

/**
 * Git for Windows before 2.54 follows NTFS junctions, so Windows deletes with Node's `rm` after
 * Git's checks. Git also deletes whatever it finds after checking once, so an unattended removal
 * never uses it: make the last inspection between this effect and the one it returns.
 */
export const prepareLinkedWorktreeRemoval = Effect.fn(
  "WorktreeRemoval.prepareLinkedWorktreeRemoval",
)(function* <A, E, R, VE = never>(input: PrepareLinkedWorktreeRemovalInput<A, E, R, VE>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const annexed =
    input.resume === true || input.release !== undefined
      ? Option.none<string>()
      : yield* annexedAdminDir(input.worktreePath);
  if (Option.isNone(annexed)) {
    return yield* prepareStandardLinkedWorktreeRemoval(input);
  }
  const adminDir = annexed.value;
  const gitFile = path.join(input.worktreePath, ".git");
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  // Replacing the link below would count as a change to an inspected checkout.
  const inspected =
    input.unattended &&
    (yield* inspectUnattended(input, adminDir).pipe(
      Effect.mapError((cause) => refuse(`cannot inspect '${input.worktreePath}'`, cause)),
    ));
  return Effect.scoped(
    Effect.gen(function* () {
      const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
      // A kept worktree's annexed files resolve only through the symlink; a gitdir
      // file is the fallback when it cannot be recreated.
      yield* Effect.addFinalizer(() =>
        fileSystem.exists(input.worktreePath).pipe(
          Effect.flatMap((kept) =>
            kept
              ? fileSystem.remove(gitFile, { force: true }).pipe(
                  Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                  Effect.catch(() => writeGitFile),
                )
              : Effect.void,
          ),
          Effect.ignore,
        ),
      );
      yield* fileSystem.remove(gitFile).pipe(
        Effect.andThen(writeGitFile),
        Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
      );
      const remove = yield* prepareStandardLinkedWorktreeRemoval(input, inspected).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
      );
      return yield* remove;
    }),
  );
});
