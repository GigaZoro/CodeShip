// @effect-diagnostics nodeBuiltinImport:off -- Process close and NTFS handles are the lifetime boundary for a tree removal.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import {
  removeWindowsDependencyStage,
  WindowsWorktreeInspectionError,
  windowsSetupHost,
} from "../../../../scripts/lib/windows-worktree-files.ts";
import { filesystemIdentity } from "../../../../scripts/lib/worktree-identity.ts";
import { runRemoveTreeChild } from "./removeTreeChild.ts";

const bulkRemovals = Semaphore.makeUnsafe(2);
// Foreground folders (review start, account checks, Git scratch, browser startup, HTML preview)
// never wait behind long bulk checkout or runtime deletes.
const foregroundRemovals = Semaphore.makeUnsafe(4);
const REMOVAL_LIMIT_MS = 60 * 60_000;

type RemovalQueue = "bulk" | "foreground";

interface RemovalOptions {
  readonly queue: RemovalQueue;
  readonly force?: boolean;
  readonly checkout?: {
    readonly identity: string;
    readonly finishedNs?: bigint;
  };
}

function removeInNode(root: string, identity: string, keepGitFile: boolean, signal: AbortSignal) {
  const data = [root, identity, keepGitFile ? "contents" : "tree"];
  const args = NodeSea.isSea()
    ? ["__remove-tree", ...data]
    : ["-e", `(${runRemoveTreeChild.toString()})(process.argv.slice(1))`, "--", ...data];
  return new Promise<void>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
    };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: NodePath.parse(root).root,
      windowsHide: true,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      signal,
      timeout: REMOVAL_LIMIT_MS,
      killSignal: "SIGKILL",
    });
    let output = "";
    let failure: Error | undefined;
    child.on("error", (error) => {
      failure = error;
    });
    child.stdout.on("error", (error) => {
      failure = error;
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (output.length < 65536) output += chunk;
    });
    child.once("close", (code) => {
      if (failure) return reject(failure);
      if (code === 0 && output === "removed") return resolve();
      try {
        reject(Object.assign(new Error("Tree removal failed"), JSON.parse(output)));
      } catch (cause) {
        reject(new Error("Tree removal process did not finish", { cause }));
      }
    });
  });
}

function platformError(target: string, cause: NodeJS.ErrnoException) {
  return PlatformError.systemError({
    _tag:
      cause.code === "ENOENT"
        ? "NotFound"
        : cause.code === "EBUSY"
          ? "Busy"
          : cause.code === "EACCES" || cause.code === "EPERM"
            ? "PermissionDenied"
            : "Unknown",
    module: "FileSystem",
    method: "remove",
    pathOrDescriptor: target,
    cause,
  });
}

async function inspectTarget(target: string, options: RemovalOptions) {
  const root = NodePath.resolve(target);
  if (!NodePath.isAbsolute(target) || NodePath.dirname(root) === root)
    throw new Error("Refusing to delete a root");
  const stat = await NodeFSP.lstat(root, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (options.force && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat) return undefined;
  if (
    options.checkout &&
    (!stat.isDirectory() ||
      filesystemIdentity(stat.ino, stat.birthtimeNs) !== options.checkout.identity)
  )
    throw new Error("Checkout changed");
  return { root, stat };
}

async function unlinkLeaf(root: string, force: boolean | undefined) {
  await NodeFSP.unlink(root).catch((error: NodeJS.ErrnoException) => {
    if (force && error.code === "ENOENT") return;
    throw error;
  });
}

async function removeDirectoryOnDisk(target: string, options: RemovalOptions, signal: AbortSignal) {
  const inspected = await inspectTarget(target, options);
  signal.throwIfAborted();
  if (!inspected) return;
  const { root, stat } = inspected;
  if (!stat.isDirectory()) return unlinkLeaf(root, options.force);
  if (!windowsSetupHost || (options.queue === "foreground" && !options.checkout))
    return removeInNode(
      root,
      [stat.dev, stat.ino, stat.birthtimeNs].join("/"),
      !!options.checkout,
      signal,
    );

  if (!stat.ino) throw new Error("Cannot identify Windows directory");
  // The walker pins every ancestor and deletes reparse points by handle, never by target.
  try {
    await removeWindowsDependencyStage(root, stat.ino, options.checkout?.finishedNs, {
      ordinaryTree: true,
      expectedVolumeSerial: stat.dev,
      keepGitFile: !!options.checkout,
      totalTimeoutMs: REMOVAL_LIMIT_MS,
      scanTimeoutMs: REMOVAL_LIMIT_MS,
      maxWorkers: 4,
      signal,
    });
  } catch (cause) {
    if (!(cause instanceof WindowsWorktreeInspectionError)) throw cause;
    const code = /\/(32|33)$/.test(cause.check) ? "EBUSY" : cause.code;
    throw Object.assign(new Error("Windows tree removal failed", { cause }), {
      code,
      path: NodePath.join(root, cause.entryPath ?? "."),
    });
  }
}

export const removeTree = Effect.fn("RemoveTree.remove")(function* (
  target: string,
  options: RemovalOptions,
) {
  // Missing paths, root checks, and leaf links never wait on a directory-removal permit.
  const initial = yield* Effect.tryPromise({
    try: async () => {
      const inspected = await inspectTarget(target, options);
      if (!inspected) return "done" as const;
      if (!inspected.stat.isDirectory()) {
        await unlinkLeaf(inspected.root, options.force);
        return "done" as const;
      }
      return "directory" as const;
    },
    catch: (cause) => platformError(target, cause as NodeJS.ErrnoException),
  });
  if (initial === "done") return;

  const slots = options.queue === "foreground" ? foregroundRemovals : bulkRemovals;
  return yield* Effect.callback<void, PlatformError.PlatformError>((resume, signal) => {
    const closed = removeDirectoryOnDisk(target, options, signal).then(
      () => resume(Effect.void),
      (cause: NodeJS.ErrnoException) => resume(Effect.fail(platformError(target, cause))),
    );
    // Interruption signals the child, but the caller's workspace lease must outlive its pipes.
    return Effect.promise(() => closed);
  }).pipe(slots.withPermit);
});

export const temporaryTree = (
  fs: FileSystem.FileSystem,
  options: Parameters<FileSystem.FileSystem["makeTempDirectory"]>[0],
  removal: Pick<RemovalOptions, "queue">,
) =>
  Effect.acquireRelease(fs.makeTempDirectory(options), (directory) =>
    removeTree(directory, { queue: removal.queue, force: true }).pipe(Effect.ignore({ log: true })),
  );
