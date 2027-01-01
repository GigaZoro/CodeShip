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

const removals = Semaphore.makeUnsafe(2);
// A baseline blocks the turn until its finalizer finishes, even after the capture times out.
const gitScratchRemovals = Semaphore.makeUnsafe(2);
const REMOVAL_LIMIT_MS = 60 * 60_000;

interface RemovalOptions {
  readonly force?: boolean;
  readonly gitScratch?: boolean;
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

async function removeOnDisk(target: string, options: RemovalOptions, signal: AbortSignal) {
  const root = NodePath.resolve(target);
  if (!NodePath.isAbsolute(target) || NodePath.dirname(root) === root)
    throw new Error("Refusing to delete a root");
  const stat = await NodeFSP.lstat(root, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (options.force && error.code === "ENOENT") return undefined;
    throw error;
  });
  signal.throwIfAborted();
  if (!stat) return;
  if (
    options.checkout &&
    (!stat.isDirectory() ||
      filesystemIdentity(stat.ino, stat.birthtimeNs) !== options.checkout.identity)
  )
    throw new Error("Checkout changed");
  if (!stat.isDirectory()) return NodeFSP.unlink(root);
  if (!windowsSetupHost || (options.gitScratch && !options.checkout))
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
  options: RemovalOptions = {},
) {
  const slots = options.gitScratch ? gitScratchRemovals : removals;
  return yield* Effect.callback<void, PlatformError.PlatformError>((resume, signal) => {
    const closed = removeOnDisk(target, options, signal).then(
      () => resume(Effect.void),
      (cause: NodeJS.ErrnoException) =>
        resume(
          Effect.fail(
            PlatformError.systemError({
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
            }),
          ),
        ),
    );
    // Interruption signals the child, but the caller's workspace lease must outlive its pipes.
    return Effect.promise(() => closed);
  }).pipe(slots.withPermit);
});

export const temporaryTree = (
  fs: FileSystem.FileSystem,
  options: Parameters<FileSystem.FileSystem["makeTempDirectory"]>[0],
  removal?: Pick<RemovalOptions, "gitScratch">,
) =>
  Effect.acquireRelease(fs.makeTempDirectory(options), (directory) =>
    removeTree(directory, { ...removal, force: true }).pipe(Effect.ignore({ log: true })),
  );
