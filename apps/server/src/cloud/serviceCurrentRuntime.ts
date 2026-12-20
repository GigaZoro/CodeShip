// @effect-diagnostics nodeBuiltinImport:off -- Shared with the standalone launcher, which has no Effect runtime.
// @effect-diagnostics globalTimers:off -- Bounded retry for Windows directory-junction replacement.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isExactServiceVersion } from "./serviceProtocol.ts";

const SERVICE_CURRENT_DIR = "current";

const WINDOWS_RENAME_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_MS = 25;

export function serviceCurrentDir(
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(baseDir, "runtime", SERVICE_CURRENT_DIR);
}

export function serviceCurrentEntryPath(
  baseDir: string,
  platform: NodeJS.Platform,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(
    serviceCurrentDir(baseDir, pathModule),
    platform === "win32" ? "t3.exe" : "t3",
  );
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime, and link syscalls must match the real host OS.
const isWindowsFs = () => NodeOS.platform() === "win32";

/** Strips Windows extended-length prefixes (`\\?\` / `\\?\UNC\`) returned by NTFS junction readlink. */
function stripWindowsExtendedPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

const normalizePath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value) : value;

const foldPath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value).toLowerCase() : value;

async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

async function renameWithWindowsRetry(source: string, destination: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await NodeFSP.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!transient || attempt >= WINDOWS_RENAME_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_RENAME_RETRY_MS));
    }
  }
}

export function serviceCurrentTargetVersion(
  versionsDir: string,
  candidate: string,
  windows = isWindowsFs(),
): string | undefined {
  const pathModule = windows ? NodePath.win32 : NodePath.posix;
  const resolvedDir = pathModule.resolve(normalizePath(versionsDir, windows));
  const resolvedCandidate = pathModule.resolve(normalizePath(candidate, windows));
  const relative = pathModule.relative(
    foldPath(resolvedDir, windows),
    foldPath(resolvedCandidate, windows),
  );
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    pathModule.isAbsolute(relative) ||
    relative.includes("/") ||
    relative.includes("\\")
  ) {
    return undefined;
  }
  const version = pathModule.basename(resolvedCandidate);
  return isExactServiceVersion(version) ? version : undefined;
}

/** The exact version `<baseDir>/runtime/current` links to, even if that version folder was removed. */
export async function readServiceCurrentVersion(baseDir: string): Promise<string | undefined> {
  const currentPath = serviceCurrentDir(baseDir);
  let linkTarget: string;
  try {
    linkTarget = await NodeFSP.readlink(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "EINVAL" || code === "ENOTDIR") return undefined;
    throw error;
  }
  const windows = isWindowsFs();
  const resolvedLink = NodePath.resolve(
    NodePath.dirname(currentPath),
    normalizePath(linkTarget, windows),
  );
  const realTarget = await NodeFSP.realpath(currentPath).catch(() => undefined);
  const versionsDir = NodePath.join(baseDir, "runtime", "versions");
  const realVersionsDir = await NodeFSP.realpath(versionsDir).catch(() => versionsDir);
  for (const candidate of [realTarget, resolvedLink]) {
    if (candidate === undefined) continue;
    for (const dir of [versionsDir, realVersionsDir]) {
      const version = serviceCurrentTargetVersion(dir, candidate, windows);
      if (version !== undefined) return version;
    }
  }
  return undefined;
}

/**
 * Points `<baseDir>/runtime/current` at `versions/<version>` using an atomic symlink rename on
 * POSIX and an unprivileged NTFS directory junction swap on Windows. Returns `true` when the
 * link changed.
 */
export async function pointServiceCurrentRuntime(
  baseDir: string,
  version: string,
): Promise<boolean> {
  if (!isExactServiceVersion(version)) {
    throw new Error(`'${version}' is not an exact t3 version.`);
  }
  const runtimeDir = NodePath.join(baseDir, "runtime");
  const currentPath = NodePath.join(runtimeDir, SERVICE_CURRENT_DIR);
  const versionDir = NodePath.join(runtimeDir, "versions", version);
  await NodeFSP.mkdir(runtimeDir, { recursive: true, mode: 0o700 });

  const windows = isWindowsFs();
  const posixRelativeTarget = NodePath.posix.join("versions", version);
  const windowsAbsoluteTarget = NodePath.resolve(versionDir);

  let existingIsLink = false;
  try {
    const stats = await NodeFSP.lstat(currentPath);
    if (!stats.isSymbolicLink()) {
      throw new Error(
        `Refusing to replace non-link path ${currentPath}; remove it and run \`t3 service install\`.`,
      );
    }
    existingIsLink = true;
    if (!windows) {
      const linkTarget = await NodeFSP.readlink(currentPath).catch(() => undefined);
      if (linkTarget === posixRelativeTarget) return false;
    } else {
      const [currentReal, targetReal] = await Promise.all([
        NodeFSP.realpath(currentPath).catch(() => undefined),
        NodeFSP.realpath(windowsAbsoluteTarget).catch(() => windowsAbsoluteTarget),
      ]);
      if (currentReal !== undefined && foldPath(currentReal, true) === foldPath(targetReal, true)) {
        return false;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const suffix = `${process.pid}.${NodeCrypto.randomUUID()}`;
  const tempPath = NodePath.join(runtimeDir, `.${SERVICE_CURRENT_DIR}.${suffix}`);
  const removeLink = (linkPath: string) =>
    (windows ? NodeFSP.rmdir(linkPath) : NodeFSP.unlink(linkPath)).catch(() => undefined);

  if (!windows) {
    await NodeFSP.symlink(posixRelativeTarget, tempPath);
    try {
      await NodeFSP.rename(tempPath, currentPath);
      await syncDirectory(runtimeDir);
    } finally {
      await removeLink(tempPath);
    }
    return true;
  }

  // NTFS directory junctions require an absolute target and need no elevated privileges.
  await NodeFSP.symlink(windowsAbsoluteTarget, tempPath, "junction");
  const displacedPath = NodePath.join(runtimeDir, `.${SERVICE_CURRENT_DIR}.previous.${suffix}`);
  try {
    if (existingIsLink) {
      await renameWithWindowsRetry(currentPath, displacedPath);
      try {
        await renameWithWindowsRetry(tempPath, currentPath);
      } catch (error) {
        await renameWithWindowsRetry(displacedPath, currentPath).catch(() => undefined);
        throw error;
      }
      await removeLink(displacedPath);
    } else {
      await renameWithWindowsRetry(tempPath, currentPath);
    }
  } finally {
    await removeLink(tempPath);
  }
  return true;
}
