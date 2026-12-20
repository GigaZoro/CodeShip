// @effect-diagnostics nodeBuiltinImport:off -- Shared with the standalone launcher, which has no Effect runtime.
// @effect-diagnostics globalTimers:off -- Bounded retry for transient Windows file rename locks.
import { readRegularFileUtf8 } from "@t3tools/shared/regularFile";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SERVICE_CURRENT_UPDATE_PENDING_FILE,
  SERVICE_FAILED_LAUNCHER_FILE,
  SERVICE_STATE_FILE,
  SERVICE_UNIT_RELOAD_PENDING_FILE,
  compareExactServiceVersions,
  decodeServiceUnit,
  encodeServiceTask,
  isExactServiceVersion,
  migrateServiceUnitToCurrent,
  normalizeComparablePath,
  parseServiceState,
  serviceUnitBaseDirOf,
  serviceUnitProgramOf,
  stripWindowsExtendedPrefix,
} from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

const SERVICE_CURRENT_DIR = "current";
const SERVICE_CURRENT_VERSION_FILE = ".version";

const WINDOWS_RENAME_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_MS = 25;

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime, and link syscalls must match the real host OS.
const isWindowsFs = () => NodeOS.platform() === "win32";

const normalizePath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value) : value;

const foldPath = (value: string, windows: boolean) =>
  windows ? stripWindowsExtendedPrefix(value).toLowerCase() : value;

const isWindowsTransientLock = (code: string) =>
  code === "EPERM" || code === "EBUSY" || code === "EACCES";

/** Fsyncs a directory after atomic renames; Windows returns EPERM and NTFS journals them itself. */
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

/** Writes a file via a synced sibling temp file and atomic rename. */
export async function replaceFileDurably(
  filePath: string,
  contents: string | Uint8Array,
): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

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

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR" || code === "ELOOP";
};

/**
 * Shared completeness check for an installed pinned runtime: verifies an exact version, a regular
 * executable file (`isFile()`), and a matching `.install-complete` regular-file sentinel.
 */
export async function pinnedRuntimeExists(
  baseDir: string,
  version: string,
  platform: NodeJS.Platform = isWindowsFs() ? "win32" : "linux",
  options?: { readonly throwOnIoError?: boolean },
): Promise<boolean> {
  if (!isExactServiceVersion(version)) return false;
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  const entryPath = NodePath.join(versionDir, platform === "win32" ? "t3.exe" : "t3");
  const sentinelPath = NodePath.join(versionDir, ".install-complete");
  try {
    const [entry, sentinel] = await Promise.all([
      NodeFSP.stat(entryPath),
      readRegularFileUtf8(sentinelPath),
    ]);
    return entry.isFile() && sentinel.trim() === version;
  } catch (error) {
    if (
      options?.throwOnIoError === true &&
      !isMissingPathError(error) &&
      !(error instanceof Error && error.message.startsWith("Expected a regular file at "))
    ) {
      throw error;
    }
    return false;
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

export interface ServiceCurrentRuntimeFs {
  readonly mkdir: (
    path: string,
    options?: { readonly recursive?: boolean; readonly mode?: number },
  ) => Promise<unknown>;
  readonly lstat: (path: string) => Promise<NodeFS.Stats>;
  readonly stat: (path: string) => Promise<NodeFS.Stats>;
  readonly link: (existingPath: string, newPath: string) => Promise<void>;
  readonly copyFile: (source: string, destination: string) => Promise<void>;
  readonly symlink: (target: string, path: string) => Promise<void>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly readlink: (path: string) => Promise<string>;
  readonly realpath: (path: string) => Promise<string>;
  readonly readFileUtf8: (path: string) => Promise<string>;
  readonly hashFile: (path: string) => Promise<string>;
  readonly replaceFile: (path: string, contents: string) => Promise<void>;
  readonly syncDir: (directory: string) => Promise<void>;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

const defaultFs: ServiceCurrentRuntimeFs = {
  mkdir: (path, options) => NodeFSP.mkdir(path, options),
  lstat: (path) => NodeFSP.lstat(path),
  stat: (path) => NodeFSP.stat(path),
  link: (existingPath, newPath) => NodeFSP.link(existingPath, newPath),
  copyFile: (source, destination) => NodeFSP.copyFile(source, destination),
  symlink: (target, path) => NodeFSP.symlink(target, path),
  rename: (oldPath, newPath) => NodeFSP.rename(oldPath, newPath),
  unlink: (path) => NodeFSP.unlink(path),
  readlink: (path) => NodeFSP.readlink(path),
  realpath: (path) => NodeFSP.realpath(path),
  readFileUtf8: (path) => NodeFSP.readFile(path, "utf8"),
  hashFile: (path) => sha256File(path),
  replaceFile: (path, contents) => replaceFileDurably(path, contents),
  syncDir: (directory) => syncDirectory(directory),
};

async function renameWithWindowsRetry(
  fs: Pick<ServiceCurrentRuntimeFs, "rename">,
  source: string,
  destination: string,
  retryMs: number,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!isWindowsTransientLock(code) || attempt >= WINDOWS_RENAME_ATTEMPTS) throw error;
      if (retryMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    }
  }
}

async function readLinkTargetVersion(
  baseDir: string,
  currentPath: string,
  windows: boolean,
  fs: Pick<ServiceCurrentRuntimeFs, "readlink" | "realpath">,
): Promise<string | undefined> {
  const linkTarget = await fs.readlink(currentPath);
  const resolvedLink = NodePath.resolve(
    NodePath.dirname(currentPath),
    normalizePath(linkTarget, windows),
  );
  const realTarget = await fs.realpath(currentPath).catch(() => undefined);
  const versionsDir = NodePath.join(baseDir, "runtime", "versions");
  const realVersionsDir = await fs.realpath(versionsDir).catch(() => versionsDir);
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
 * The exact version `<baseDir>/runtime/current` depends on through a symlink or junction.
 * Returns `undefined` when `runtime/current` is missing or is a real directory holding an
 * independent Windows hardlinked/copied executable. Rethrows unexpected I/O errors so pruning
 * fails closed.
 */
export async function readServiceCurrentLinkVersion(
  baseDir: string,
  options?: { readonly windowsFs?: boolean; readonly fs?: Partial<ServiceCurrentRuntimeFs> },
): Promise<string | undefined> {
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? isWindowsFs();
  const currentPath = serviceCurrentDir(baseDir);
  let stats: NodeFS.Stats;
  try {
    stats = await fs.lstat(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (!stats.isSymbolicLink()) return undefined;
  return readLinkTargetVersion(baseDir, currentPath, windows, fs);
}

/**
 * The exact version currently published at `<baseDir>/runtime/current` — the symlink target on
 * POSIX, or the `.version` stamp inside the Windows `runtime/current` directory.
 */
export async function readServiceCurrentVersion(
  baseDir: string,
  options?: { readonly windowsFs?: boolean; readonly fs?: Partial<ServiceCurrentRuntimeFs> },
): Promise<string | undefined> {
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? isWindowsFs();
  const currentPath = serviceCurrentDir(baseDir);
  let stats: NodeFS.Stats;
  try {
    stats = await fs.lstat(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    return readLinkTargetVersion(baseDir, currentPath, windows, fs);
  }
  if (!stats.isDirectory()) return undefined;
  const versionPath = NodePath.join(currentPath, SERVICE_CURRENT_VERSION_FILE);
  try {
    const raw = (await fs.readFileUtf8(versionPath)).trim();
    return isExactServiceVersion(raw) ? raw : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw error;
  }
}

async function executablesMatch(
  sourceEntry: string,
  sourceStats: NodeFS.Stats,
  currentEntry: string,
  currentStats: NodeFS.Stats,
  fs: Pick<ServiceCurrentRuntimeFs, "hashFile">,
): Promise<boolean> {
  if (
    currentStats.dev === sourceStats.dev &&
    currentStats.ino === sourceStats.ino &&
    currentStats.ino !== 0
  ) {
    return true;
  }
  if (currentStats.size !== sourceStats.size) return false;
  return Promise.all([fs.hashFile(sourceEntry), fs.hashFile(currentEntry)])
    .then(([sourceDigest, existingDigest]) => sourceDigest === existingDigest)
    .catch(() => false);
}

/**
 * Resolves the version actually backed by `runtime/current`. On Windows directory layouts,
 * verifies `current/t3.exe` bytes against `versions/<stamped>/t3.exe` so stale `.version` stamps
 * from interrupted publications never hide a failed executable.
 */
export async function readVerifiedServiceCurrentVersion(
  baseDir: string,
  options?: {
    readonly targetPlatform?: NodeJS.Platform;
    readonly windowsFs?: boolean;
    readonly fs?: Partial<ServiceCurrentRuntimeFs>;
  },
): Promise<string | undefined> {
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? (options?.targetPlatform === "win32" || isWindowsFs());
  const currentPath = serviceCurrentDir(baseDir);
  let stats: NodeFS.Stats;
  try {
    stats = await fs.lstat(currentPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    return readLinkTargetVersion(baseDir, currentPath, windows, fs);
  }
  if (!stats.isDirectory()) return undefined;
  const entryName = (options?.targetPlatform ?? "win32") === "win32" ? "t3.exe" : "t3";
  const currentEntry = NodePath.join(currentPath, entryName);
  let currentStats: NodeFS.Stats;
  try {
    currentStats = await fs.lstat(currentEntry);
    if (currentStats.isSymbolicLink() || !currentStats.isFile()) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  const stamped = await readServiceCurrentVersion(baseDir, { windowsFs: windows, fs });
  const versionsDir = NodePath.join(baseDir, "runtime", "versions");
  const matchesVersion = async (version: string): Promise<"match" | "mismatch" | "missing"> => {
    const sourceEntry = NodePath.join(versionsDir, version, entryName);
    try {
      const sourceStats = await fs.stat(sourceEntry);
      if (!sourceStats.isFile()) return "mismatch";
      return (await executablesMatch(sourceEntry, sourceStats, currentEntry, currentStats, fs))
        ? "match"
        : "mismatch";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      throw error;
    }
  };
  let stampedMismatch = false;
  if (stamped !== undefined) {
    const stampedCheck = await matchesVersion(stamped);
    if (stampedCheck === "match") return stamped;
    if (stampedCheck === "mismatch") stampedMismatch = true;
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(versionsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return stampedMismatch ? undefined : stamped;
    throw error;
  }
  const candidates = entries
    .filter((entry) => isExactServiceVersion(entry) && entry !== stamped)
    .toSorted((left, right) => compareExactServiceVersions(right, left));
  for (const candidate of candidates) {
    if ((await matchesVersion(candidate)) === "match") return candidate;
  }
  return stampedMismatch ? undefined : stamped;
}

export interface PointServiceCurrentOptions {
  /** Target platform for choosing `t3.exe` vs `t3` on Windows directory publication. */
  readonly targetPlatform?: NodeJS.Platform;
  /** On Windows, keep an existing running executable in place when `MoveFileExW` returns a lock error. */
  readonly allowLocked?: boolean;
  /** Override host filesystem mode (for deterministic cross-platform testing). */
  readonly windowsFs?: boolean;
  /** Override retry delay in ms (for deterministic testing). */
  readonly windowsRenameRetryMs?: number;
  /** Override filesystem operations (for deterministic interruption testing). */
  readonly fs?: Partial<ServiceCurrentRuntimeFs>;
}

export interface PointServiceCurrentResult {
  readonly changed: boolean;
  readonly locked: boolean;
}

/**
 * Publishes `<baseDir>/runtime/current` without a missing-path window: atomic symlink rename on
 * POSIX, or atomic in-place `MoveFileExW` over a hardlinked/copied executable on Windows.
 */
export async function pointServiceCurrentRuntime(
  baseDir: string,
  version: string,
  options?: PointServiceCurrentOptions,
): Promise<PointServiceCurrentResult> {
  if (!isExactServiceVersion(version)) {
    throw new Error(`'${version}' is not an exact t3 version.`);
  }
  const fs = { ...defaultFs, ...options?.fs };
  const windows = options?.windowsFs ?? (options?.targetPlatform === "win32" || isWindowsFs());
  const runtimeDir = NodePath.join(baseDir, "runtime");
  const currentPath = NodePath.join(runtimeDir, SERVICE_CURRENT_DIR);
  await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });

  if (!windows) {
    const posixRelativeTarget = NodePath.posix.join("versions", version);
    try {
      const stats = await fs.lstat(currentPath);
      if (!stats.isSymbolicLink()) {
        throw new Error(
          `Refusing to replace non-link path ${currentPath}; remove it and run \`t3 service install\`.`,
        );
      }
      const linkTarget = await fs.readlink(currentPath).catch(() => undefined);
      if (linkTarget === posixRelativeTarget) {
        await fs.unlink(currentUpdatePendingPath(baseDir)).catch(() => undefined);
        return { changed: false, locked: false };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const suffix = `${process.pid}.${NodeCrypto.randomUUID()}`;
    const tempPath = NodePath.join(runtimeDir, `.${SERVICE_CURRENT_DIR}.${suffix}`);
    await fs.symlink(posixRelativeTarget, tempPath);
    try {
      await fs.rename(tempPath, currentPath);
      await fs.syncDir(runtimeDir);
    } finally {
      await fs.unlink(tempPath).catch(() => undefined);
    }
    await fs.unlink(currentUpdatePendingPath(baseDir)).catch(() => undefined);
    return { changed: true, locked: false };
  }

  // Windows: keep `runtime/current` a real directory and replace the executable file atomically.
  try {
    const stats = await fs.lstat(currentPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(
        `Refusing to replace unexpected path ${currentPath}; remove it and run \`t3 service install\`.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await fs.mkdir(currentPath, { recursive: true, mode: 0o700 });
  }

  const entryName = (options?.targetPlatform ?? "win32") === "win32" ? "t3.exe" : "t3";
  const sourceEntry = NodePath.join(runtimeDir, "versions", version, entryName);
  const currentEntry = NodePath.join(currentPath, entryName);
  const versionFile = NodePath.join(currentPath, SERVICE_CURRENT_VERSION_FILE);

  const sourceStats = await fs.stat(sourceEntry);
  if (!sourceStats.isFile()) {
    throw new Error(`Runtime executable ${sourceEntry} is not a regular file.`);
  }

  let existingEntryStats: NodeFS.Stats | undefined;
  try {
    const stats = await fs.lstat(currentEntry);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        `Refusing to replace unexpected path ${currentEntry}; remove it and run \`t3 service install\`.`,
      );
    }
    existingEntryStats = stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const recordedVersion = await readServiceCurrentVersion(baseDir, {
    windowsFs: windows,
    fs,
  }).catch(() => undefined);
  // Verify byte equality independent of `.version` so interrupted stamp writes repair in-place.
  if (
    existingEntryStats !== undefined &&
    (await executablesMatch(sourceEntry, sourceStats, currentEntry, existingEntryStats, fs))
  ) {
    const stampChanged = recordedVersion !== version;
    if (stampChanged) {
      await fs.replaceFile(versionFile, `${version}\n`);
    }
    await fs.unlink(currentUpdatePendingPath(baseDir)).catch(() => undefined);
    return { changed: stampChanged, locked: false };
  }

  const suffix = `${process.pid}.${NodeCrypto.randomUUID()}`;
  const tempEntry = NodePath.join(currentPath, `.${entryName}.${suffix}`);
  try {
    try {
      await fs.link(sourceEntry, tempEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        code !== "EXDEV" &&
        code !== "ENOTSUP" &&
        code !== "EPERM" &&
        code !== "EACCES" &&
        code !== "ENOSYS"
      ) {
        throw error;
      }
      await fs.copyFile(sourceEntry, tempEntry);
    }
    try {
      await renameWithWindowsRetry(
        fs,
        tempEntry,
        currentEntry,
        options?.windowsRenameRetryMs ?? WINDOWS_RENAME_RETRY_MS,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        options?.allowLocked === true &&
        existingEntryStats !== undefined &&
        isWindowsTransientLock(code)
      ) {
        await fs.replaceFile(currentUpdatePendingPath(baseDir), `${version}\n`);
        return { changed: false, locked: true };
      }
      throw error;
    }
    await fs.replaceFile(versionFile, `${version}\n`);
    await fs.unlink(currentUpdatePendingPath(baseDir)).catch(() => undefined);
    return { changed: true, locked: false };
  } finally {
    await fs.unlink(tempEntry).catch(() => undefined);
  }
}

export interface UnitReloadPendingState {
  readonly pending: boolean;
  /** Previously loaded launcher executables that pruning must keep until reload succeeds. */
  readonly programs: ReadonlyArray<string>;
  /** When true, reload state cannot enumerate every still-loaded executable; suspend pruning. */
  readonly suspendPrune: boolean;
  /** True only for pure legacy-to-stable migrations where booting `runtime/current` proves reload. */
  readonly clearOnStableStart: boolean;
}

export function unitReloadPendingPath(
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(baseDir, "runtime", SERVICE_UNIT_RELOAD_PENDING_FILE);
}

/**
 * Reads `.unit-reload-pending`. Missing files return `pending: false`. Empty or unparseable
 * markers fail closed (`suspendPrune: true`), and unexpected I/O errors rethrow.
 */
export async function readUnitReloadPending(baseDir: string): Promise<UnitReloadPendingState> {
  const markerPath = unitReloadPendingPath(baseDir);
  let raw: string;
  try {
    raw = await NodeFSP.readFile(markerPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { pending: false, programs: [], suspendPrune: false, clearOnStableStart: false };
    }
    throw error;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { pending: true, programs: [], suspendPrune: true, clearOnStableStart: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      readonly previousPrograms?: unknown;
      readonly suspendPrune?: unknown;
      readonly clearOnStableStart?: unknown;
    };
    const programs = Array.isArray(parsed?.previousPrograms)
      ? parsed.previousPrograms.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
        )
      : undefined;
    if (programs === undefined) {
      return { pending: true, programs: [], suspendPrune: true, clearOnStableStart: false };
    }
    const suspendPrune = parsed.suspendPrune === true || programs.length === 0;
    const clearOnStableStart = !suspendPrune && parsed.clearOnStableStart === true;
    return { pending: true, programs, suspendPrune, clearOnStableStart };
  } catch {
    return { pending: true, programs: [], suspendPrune: true, clearOnStableStart: false };
  }
}

/**
 * Durably records the previously loaded launcher executable(s) before rewriting a unit file,
 * merging with any existing pending reload marker so repeated failed reloads never drop an
 * older manager-held version. Throws on failure so callers abort before rewriting the unit.
 */
export async function recordUnitReloadPending(
  baseDir: string,
  previousPrograms: ReadonlyArray<string>,
  options?: { readonly suspendPrune?: boolean; readonly clearOnStableStart?: boolean },
): Promise<void> {
  const markerPath = unitReloadPendingPath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(markerPath), { recursive: true, mode: 0o700 });
  const existing = await readUnitReloadPending(baseDir).catch(() => ({
    pending: true,
    programs: [] as ReadonlyArray<string>,
    suspendPrune: true,
    clearOnStableStart: false,
  }));
  const merged = Array.from(
    new Set([...existing.programs, ...previousPrograms.filter((entry) => entry.trim().length > 0)]),
  );
  const suspendPrune =
    existing.suspendPrune || options?.suspendPrune === true || merged.length === 0;
  const clearOnStableStart =
    !suspendPrune &&
    options?.clearOnStableStart === true &&
    (!existing.pending || existing.clearOnStableStart);
  const generation = NodeCrypto.randomUUID();
  await replaceFileDurably(
    markerPath,
    `${JSON.stringify({ previousPrograms: merged, suspendPrune, clearOnStableStart, generation }, null, 2)}\n`,
  );
}

/** Reads the exact raw contents of `.unit-reload-pending` (`undefined` when absent). */
export async function readUnitReloadPendingSnapshot(baseDir: string): Promise<string | undefined> {
  try {
    return await NodeFSP.readFile(unitReloadPendingPath(baseDir), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

export async function clearUnitReloadPending(
  baseDir: string,
  options?: { readonly expectedSnapshot?: string },
): Promise<void> {
  if (options?.expectedSnapshot !== undefined) {
    const current = await readUnitReloadPendingSnapshot(baseDir);
    if (current === undefined || current !== options.expectedSnapshot) return;
  }
  await NodeFSP.rm(unitReloadPendingPath(baseDir), { force: true });
}

export interface FailedLauncherRecord {
  readonly failedVersion: string;
  readonly fallbackVersion?: string;
}

export function failedLauncherPath(
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string {
  return pathModule.join(baseDir, "runtime", SERVICE_FAILED_LAUNCHER_FILE);
}

/**
 * Reads `.failed-launcher` (JSON `{ failedVersion, fallbackVersion? }` or legacy plain version).
 * Returns `undefined` when absent; rethrows unexpected I/O errors so callers fail closed.
 */
export async function readFailedLauncherRecord(
  baseDir: string,
): Promise<FailedLauncherRecord | undefined> {
  let raw: string;
  try {
    raw = (await NodeFSP.readFile(failedLauncherPath(baseDir), "utf8")).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (raw.length === 0) return undefined;
  if (isExactServiceVersion(raw)) return { failedVersion: raw };
  try {
    const parsed = JSON.parse(raw) as {
      readonly failedVersion?: unknown;
      readonly fallbackVersion?: unknown;
    };
    if (typeof parsed?.failedVersion !== "string" || !isExactServiceVersion(parsed.failedVersion)) {
      return undefined;
    }
    const fallbackVersion =
      typeof parsed.fallbackVersion === "string" &&
      isExactServiceVersion(parsed.fallbackVersion) &&
      parsed.fallbackVersion !== parsed.failedVersion
        ? parsed.fallbackVersion
        : undefined;
    return {
      failedVersion: parsed.failedVersion,
      ...(fallbackVersion === undefined ? {} : { fallbackVersion }),
    };
  } catch {
    return undefined;
  }
}

export async function recordFailedLauncher(
  baseDir: string,
  record: FailedLauncherRecord,
): Promise<void> {
  const markerPath = failedLauncherPath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(markerPath), { recursive: true, mode: 0o700 });
  const payload: FailedLauncherRecord = {
    failedVersion: record.failedVersion,
    ...(record.fallbackVersion !== undefined &&
    isExactServiceVersion(record.fallbackVersion) &&
    record.fallbackVersion !== record.failedVersion
      ? { fallbackVersion: record.fallbackVersion }
      : {}),
  };
  await replaceFileDurably(markerPath, `${JSON.stringify(payload)}\n`);
}

/** Picks a complete non-failed launcher version to repair an already-published failed `current`. */
export async function findWorkingFallbackLauncherVersion(
  baseDir: string,
  failedRecord: FailedLauncherRecord,
  runtimeExists: (baseDir: string, version: string) => Promise<boolean>,
  options?: {
    readonly probe?: (version: string) => Promise<boolean>;
    readonly readdir?: (dir: string) => Promise<ReadonlyArray<string>>;
  },
): Promise<string | undefined> {
  const isEligible = async (version: string): Promise<boolean> => {
    if (!(await runtimeExists(baseDir, version))) return false;
    return options?.probe === undefined ? true : await options.probe(version);
  };
  if (
    failedRecord.fallbackVersion !== undefined &&
    failedRecord.fallbackVersion !== failedRecord.failedVersion &&
    (await isEligible(failedRecord.fallbackVersion))
  ) {
    return failedRecord.fallbackVersion;
  }
  const versionsDir = NodePath.join(baseDir, "runtime", "versions");
  let entries: ReadonlyArray<string>;
  try {
    entries = await (options?.readdir ?? ((dir: string) => NodeFSP.readdir(dir)))(versionsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  const candidates = entries
    .filter((entry) => isExactServiceVersion(entry) && entry !== failedRecord.failedVersion)
    .toSorted((left, right) => compareExactServiceVersions(right, left));
  for (const candidate of candidates) {
    if (await isEligible(candidate)) return candidate;
  }
  return undefined;
}

const currentUpdatePendingPath = (
  baseDir: string,
  pathModule: Pick<typeof NodePath, "join"> = NodePath,
): string => pathModule.join(baseDir, "runtime", SERVICE_CURRENT_UPDATE_PENDING_FILE);

/** Reads `.current-update-pending`; empty or corrupt markers fail closed (`pending: true`). */
export async function readCurrentUpdatePending(
  baseDir: string,
): Promise<{ readonly pending: boolean; readonly version?: string }> {
  try {
    const raw = (await NodeFSP.readFile(currentUpdatePendingPath(baseDir), "utf8")).trim();
    return isExactServiceVersion(raw) ? { pending: true, version: raw } : { pending: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT" || code === "ENOTDIR") return { pending: false };
    throw error;
  }
}

export async function clearCurrentUpdatePending(baseDir: string): Promise<void> {
  await NodeFSP.rm(currentUpdatePendingPath(baseDir), { force: true });
}

const canonicalizeSync = (dir: string): string => {
  try {
    return NodeFS.realpathSync(dir);
  } catch {
    return NodePath.resolve(dir);
  }
};

function isStableServiceUnitProgram(
  program: string | undefined,
  ownedBaseDirs: ReadonlyArray<string>,
  windowsTask: boolean,
  canonicalizeDir: (dir: string) => string = canonicalizeSync,
): boolean {
  if (program === undefined) return false;
  const actual = normalizeComparablePath(program, windowsTask);
  const pathModule = windowsTask ? NodePath.win32 : NodePath.posix;
  const platform: NodeJS.Platform = windowsTask ? "win32" : "linux";
  const candidates = new Set<string>();
  for (const dir of ownedBaseDirs) {
    if (dir === "") continue;
    candidates.add(
      normalizeComparablePath(serviceCurrentEntryPath(dir, platform, pathModule), windowsTask),
    );
    const canonical = canonicalizeDir(dir);
    candidates.add(
      normalizeComparablePath(
        serviceCurrentEntryPath(canonical, platform, pathModule),
        windowsTask,
      ),
    );
  }
  if (candidates.has(actual)) return true;
  const cleaned = normalizePath(program, windowsTask);
  const programDir = pathModule.dirname(cleaned);
  const entryName = pathModule.basename(cleaned);
  const dirBase = windowsTask
    ? pathModule.basename(programDir).toLowerCase()
    : pathModule.basename(programDir);
  // Canonicalize the parent `runtime` dir without following the `current` symlink into `versions/<v>`.
  const canonicalProgram =
    dirBase === SERVICE_CURRENT_DIR
      ? pathModule.join(
          canonicalizeDir(pathModule.dirname(programDir)),
          SERVICE_CURRENT_DIR,
          entryName,
        )
      : pathModule.join(canonicalizeDir(programDir), entryName);
  return candidates.has(normalizeComparablePath(canonicalProgram, windowsTask));
}

export interface ReconcileServiceUnitInput {
  readonly baseDir: string;
  readonly version: string;
  readonly unit?: {
    readonly path: string;
    /** Returns `false` when the manager cannot live-reload the unit in-place (launchd). */
    readonly reload: () => Promise<boolean | void>;
  };
  /** Executable path the service manager used to start this outer launcher, for reload adoption. */
  readonly startedProgram?: string;
  readonly expectedState?: {
    readonly activeVersion: string;
    readonly updateId: string | undefined;
    readonly updateStatus: string | undefined;
  };
  /** Acquire `statePath` before `unit.path` (canonical order for out-of-launcher callers). */
  readonly lockStateFirst?: boolean;
  readonly allowCurrentDowngrade?: boolean;
  readonly allowLocked?: boolean;
  readonly targetPlatform?: NodeJS.Platform;
  /** Configured Windows system root for validating `<SystemRoot>\System32\conhost.exe`. */
  readonly windowsSystemRoot?: string;
  /** When true, act only to migrate a legacy versioned unit (server-activation compatibility path). */
  readonly legacyMigrationOnly?: boolean;
  /** Verifies a new launcher version via `T3_SERVICE_LAUNCHER_PROBE=1` before publishing it. */
  readonly probeLauncher?: (version: string) => Promise<boolean>;
  readonly runtimeExists: (baseDir: string, version: string) => Promise<boolean>;
  readonly log: (line: string) => void;
}

/**
 * Reconciles `<baseDir>/runtime/current` and any installed service unit under the cross-process
 * selection lease(s). Preserves failed-launcher fallbacks, defers locked Windows executable
 * updates, keeps `.unit-reload-pending` until reload or manager adoption, and warns on custom paths.
 */
export async function reconcileInstalledServiceUnit(
  input: ReconcileServiceUnitInput,
): Promise<void> {
  const statePath = NodePath.join(input.baseDir, "runtime", SERVICE_STATE_FILE);
  const unit = input.unit;
  const runBody = async (): Promise<void> => {
    const rawState = await NodeFSP.readFile(statePath, "utf8");
    const selected = parseServiceState(rawState);
    if (selected === undefined) return;
    if (input.expectedState !== undefined) {
      if (
        selected.activeVersion !== input.expectedState.activeVersion ||
        selected.update?.id !== input.expectedState.updateId ||
        selected.update?.status !== input.expectedState.updateStatus
      ) {
        return;
      }
    } else if (selected.activeVersion !== input.version || selected.update?.status === "pending") {
      return;
    }

    const failedRecord = await readFailedLauncherRecord(input.baseDir);
    const failedLauncher = failedRecord?.failedVersion;
    const keepNewerExisting = async (candidate: string | undefined): Promise<boolean> =>
      input.allowCurrentDowngrade !== true &&
      candidate !== undefined &&
      candidate !== failedLauncher &&
      isExactServiceVersion(candidate) &&
      compareExactServiceVersions(candidate, input.version) > 0 &&
      (await input.runtimeExists(input.baseDir, candidate));

    const publishOptions: PointServiceCurrentOptions = {
      ...(input.allowLocked === undefined ? {} : { allowLocked: input.allowLocked }),
      ...(input.targetPlatform === undefined ? {} : { targetPlatform: input.targetPlatform }),
    };

    const repairPublishedFailedCurrent = async (
      currentVersion: string | undefined,
      platform: NodeJS.Platform,
    ): Promise<boolean> => {
      if (
        failedRecord === undefined ||
        (currentVersion !== failedRecord.failedVersion && currentVersion !== undefined)
      ) {
        return false;
      }
      const fallback = await findWorkingFallbackLauncherVersion(
        input.baseDir,
        failedRecord,
        input.runtimeExists,
        ...(input.probeLauncher === undefined ? [] : [{ probe: input.probeLauncher }]),
      );
      if (fallback === undefined) {
        input.log(
          `[service-launcher] runtime/current still points to failed launcher t3@${failedRecord.failedVersion} and no working fallback runtime is available.\n`,
        );
        return false;
      }
      const repaired = await pointServiceCurrentRuntime(input.baseDir, fallback, {
        ...publishOptions,
        targetPlatform: platform,
      });
      input.log(
        repaired.locked
          ? `[service-launcher] Deferred repair of failed launcher t3@${failedRecord.failedVersion} back to t3@${fallback} until restart.\n`
          : `[service-launcher] Repaired runtime/current from failed launcher t3@${failedRecord.failedVersion} back to t3@${fallback}.\n`,
      );
      return true;
    };

    const publishCurrent = async (
      targetVersion: string,
      platform: NodeJS.Platform,
      currentVersion?: string,
      fallbackHint?: string,
      options?: { readonly forceProbe?: boolean; readonly skipProbe?: boolean },
    ) => {
      const effectiveCurrent =
        currentVersion ??
        (await readVerifiedServiceCurrentVersion(input.baseDir, {
          targetPlatform: platform,
        }).catch(() => undefined));
      if (failedLauncher === targetVersion) {
        const pendingCurrent = await readCurrentUpdatePending(input.baseDir).catch(() => ({
          pending: false,
          version: undefined,
        }));
        if (pendingCurrent.pending && pendingCurrent.version === failedLauncher) {
          await clearCurrentUpdatePending(input.baseDir).catch(() => undefined);
        }
        if (!(await repairPublishedFailedCurrent(effectiveCurrent, platform))) {
          input.log(
            `[service-launcher] Skipping runtime/current update to t3@${targetVersion} because its launcher previously failed.\n`,
          );
        }
        return { published: false, locked: false } as const;
      }
      if (
        input.probeLauncher !== undefined &&
        options?.skipProbe !== true &&
        (options?.forceProbe === true || effectiveCurrent !== targetVersion)
      ) {
        const probeOk = await input.probeLauncher(targetVersion).catch(() => false);
        if (!probeOk) {
          const fallbackVersion =
            effectiveCurrent !== undefined && effectiveCurrent !== targetVersion
              ? effectiveCurrent
              : fallbackHint !== undefined && fallbackHint !== targetVersion
                ? fallbackHint
                : undefined;
          await recordFailedLauncher(input.baseDir, {
            failedVersion: targetVersion,
            ...(fallbackVersion === undefined ? {} : { fallbackVersion }),
          }).catch(() => undefined);
          input.log(
            `[service-launcher] Skipping runtime/current update to t3@${targetVersion} because its launcher probe failed.\n`,
          );
          return { published: false, locked: false } as const;
        }
      }
      const result = await pointServiceCurrentRuntime(input.baseDir, targetVersion, {
        ...publishOptions,
        targetPlatform: platform,
      });
      if (result.locked) {
        input.log(
          `[service-launcher] Stable launcher ${serviceCurrentEntryPath(input.baseDir, platform)} is locked; deferred update to t3@${targetVersion} until the next restart.\n`,
        );
      }
      return { published: true, locked: result.locked } as const;
    };

    if (unit === undefined) {
      if (input.legacyMigrationOnly === true) return;
      const hostPlatform = input.targetPlatform ?? (isWindowsFs() ? "win32" : "linux");
      const currentVersion = await readVerifiedServiceCurrentVersion(input.baseDir, {
        targetPlatform: hostPlatform,
      }).catch(() => undefined);
      if (await keepNewerExisting(currentVersion)) return;
      await publishCurrent(input.version, hostPlatform, currentVersion);
      return;
    }

    const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
    const installedBaseDir = serviceUnitBaseDirOf(contents);
    const real = (dir: string) => NodeFSP.realpath(dir).catch(() => NodePath.resolve(dir));
    if (
      installedBaseDir === undefined ||
      (await real(installedBaseDir)) !== (await real(input.baseDir))
    ) {
      return;
    }

    const ownedBaseDirs = [installedBaseDir, input.baseDir];
    const windowsTask = unit.path.endsWith(".xml") || contents.includes("<Task ");
    const unitPlatform: NodeJS.Platform = input.targetPlatform ?? (windowsTask ? "win32" : "linux");
    const migrated = migrateServiceUnitToCurrent(contents, {
      ownedBaseDirs,
      canonicalizeDir: canonicalizeSync,
      ...(input.windowsSystemRoot === undefined
        ? {}
        : { windowsSystemRoot: input.windowsSystemRoot }),
    });
    if (migrated !== undefined) {
      const legacyFallback =
        migrated.fromVersion !== input.version &&
        migrated.fromVersion !== failedLauncher &&
        (await input.runtimeExists(input.baseDir, migrated.fromVersion))
          ? migrated.fromVersion
          : undefined;
      let targetVersion: string | undefined;
      if (await keepNewerExisting(migrated.fromVersion)) {
        targetVersion = migrated.fromVersion;
      } else if (failedRecord !== undefined && failedRecord.failedVersion === input.version) {
        if (input.legacyMigrationOnly === true) {
          input.log(
            `[service-launcher] Skipping compatibility unit migration for ${unit.path} because t3@${input.version} failed as a launcher.\n`,
          );
          return;
        }
        targetVersion =
          legacyFallback ??
          (await findWorkingFallbackLauncherVersion(
            input.baseDir,
            failedRecord,
            input.runtimeExists,
            ...(input.probeLauncher === undefined ? [] : [{ probe: input.probeLauncher }]),
          ));
      } else {
        targetVersion = input.version;
      }
      if (targetVersion === undefined) {
        input.log(
          `[service-launcher] Skipping unit migration for ${unit.path} because t3@${input.version} failed as a launcher and no working fallback runtime is available.\n`,
        );
        return;
      }
      let published = await publishCurrent(targetVersion, unitPlatform, undefined, legacyFallback, {
        forceProbe: true,
      });
      if (!published.published) {
        if (
          input.legacyMigrationOnly !== true &&
          legacyFallback !== undefined &&
          legacyFallback !== targetVersion
        ) {
          targetVersion = legacyFallback;
          published = await publishCurrent(targetVersion, unitPlatform, undefined, undefined, {
            skipProbe: true,
          });
        }
        if (!published.published) return;
      }
      await recordUnitReloadPending(input.baseDir, migrated.previousReferences, {
        clearOnStableStart: true,
      });
      await replaceFileDurably(
        unit.path,
        unit.path.endsWith(".xml") ? encodeServiceTask(migrated.contents) : migrated.contents,
      );
      input.log(
        `[service-launcher] Migrated ${unit.path} from t3@${migrated.fromVersion} to the stable launcher (t3@${targetVersion}).\n`,
      );
      const reloaded = (await unit.reload()) !== false;
      if (reloaded) {
        await clearUnitReloadPending(input.baseDir).catch(() => undefined);
      } else {
        input.log(
          `[service-launcher] Service manager reload for ${unit.path} is deferred until restart; keeping t3@${migrated.fromVersion} protected from pruning.\n`,
        );
      }
      return;
    }

    if (input.legacyMigrationOnly === true) {
      // Retry manager registration/reload only when an earlier legacy migration rewrote the unit
      // file before failing to reload it; never touch runtime/current or install() markers here.
      const reloadState = await readUnitReloadPending(input.baseDir).catch(() => ({
        pending: false,
        programs: [] as ReadonlyArray<string>,
        suspendPrune: false,
        clearOnStableStart: false,
      }));
      if (reloadState.pending && reloadState.clearOnStableStart && !reloadState.suspendPrune) {
        const reloaded = (await unit.reload()) !== false;
        if (reloaded) {
          await clearUnitReloadPending(input.baseDir).catch(() => undefined);
        }
      }
      return;
    }

    const currentVersion = await readVerifiedServiceCurrentVersion(input.baseDir, {
      targetPlatform: unitPlatform,
    }).catch(() => undefined);
    if (!(await keepNewerExisting(currentVersion))) {
      await publishCurrent(input.version, unitPlatform, currentVersion);
    }

    const program = serviceUnitProgramOf(
      contents,
      input.windowsSystemRoot === undefined
        ? undefined
        : { windowsSystemRoot: input.windowsSystemRoot },
    );
    if (!isStableServiceUnitProgram(program, ownedBaseDirs, windowsTask, canonicalizeSync)) {
      const expected = serviceCurrentEntryPath(
        installedBaseDir,
        windowsTask ? "win32" : "linux",
        windowsTask ? NodePath.win32 : NodePath.posix,
      );
      input.log(
        `[service-launcher] Service unit ${unit.path} starts ${program ?? "(unknown)"} instead of ${expected}; run \`t3 service install\` to repair it.\n`,
      );
    }

    const reloadState = await readUnitReloadPending(input.baseDir).catch(() => ({
      pending: true,
      programs: [] as ReadonlyArray<string>,
      suspendPrune: true,
      clearOnStableStart: false,
    }));
    if (reloadState.pending) {
      const reloaded = (await unit.reload()) !== false;
      if (reloaded) {
        await clearUnitReloadPending(input.baseDir).catch(() => undefined);
        return;
      }
      // Only clear without a live manager reload (launchd) when the marker came strictly from a
      // pure legacy-to-stable migration whose previous definition never used `runtime/current`.
      const previousAlreadyUsedStable = reloadState.programs.some((prev) =>
        isStableServiceUnitProgram(prev, ownedBaseDirs, windowsTask, canonicalizeSync),
      );
      const adoptedStableLauncher =
        reloadState.clearOnStableStart &&
        !reloadState.suspendPrune &&
        reloadState.programs.length > 0 &&
        !previousAlreadyUsedStable &&
        input.startedProgram !== undefined &&
        isStableServiceUnitProgram(
          input.startedProgram,
          ownedBaseDirs,
          windowsTask,
          canonicalizeSync,
        );
      if (adoptedStableLauncher) {
        await clearUnitReloadPending(input.baseDir).catch(() => undefined);
      }
    }
  };

  if (input.lockStateFirst === true && unit !== undefined) {
    const releaseState = await acquireServiceSelectionLock(statePath);
    try {
      const releaseUnit = await acquireServiceSelectionLock(unit.path);
      try {
        await runBody();
      } finally {
        releaseUnit();
      }
    } finally {
      releaseState();
    }
    return;
  }

  const release = await acquireServiceSelectionLock(unit === undefined ? statePath : unit.path);
  try {
    await runBody();
  } finally {
    release();
  }
}
